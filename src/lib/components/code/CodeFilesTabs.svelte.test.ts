import CodeFiles from "./CodeFiles.svelte";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { clearFileTabs } from "#lib/stores/codeFileTabs.ts";
import type { FileEntry, FilesReadResult } from "#lib/types/machineProtocol.ts";

/**
 * Tabs in the Files pane (ADR 0135 part 4): several open files, an unsaved
 * marker, the edits kept across a switch and across the pane being left, the
 * close question in the page, and the live-refresh rules per tab. The machine
 * is a controllable fake; the components are the real ones.
 */
const api = vi.hoisted(() => ({
	listWorkspaceFiles: vi.fn(),
	readWorkspaceFile: vi.fn(),
	statWorkspaceFile: vi.fn(),
	workspaceFileStatus: vi.fn(),
	writeWorkspaceFile: vi.fn(),
	findWorkspaceFiles: vi.fn(),
}));
const watch = vi.hoisted(() => ({
	starts: [] as Array<{
		paths: string[];
		onChange: (c: { paths: string[]; overflow: boolean }) => void;
		stop: ReturnType<typeof vi.fn>;
	}>,
}));

vi.mock("#lib/codeApi.ts", () => ({
	CodeApiError: class CodeApiError extends Error {
		status = 500;
	},
	FileConflictError: class FileConflictError extends Error {
		revision: string | null = null;
	},
	...api,
	uploadWorkspaceFile: vi.fn(),
	grepWorkspaceFiles: vi.fn(),
	gitStatus: vi.fn(),
	gitBranches: vi.fn(),
	gitDiff: vi.fn(),
	gitStage: vi.fn(),
	gitUnstage: vi.fn(),
	gitCommit: vi.fn(),
	gitSwitchBranch: vi.fn(),
	GitCommitError: class GitCommitError extends Error {},
	workspaceFileDownloadUrl: () => "",
	workspaceFileZipUrl: () => "",
	workspaceFileRawUrl: () => "",
}));
vi.mock("#lib/utils/codeFileWatch.ts", () => ({
	watchWorkspaceFiles: (opts: {
		paths: string[];
		onChange: (c: { paths: string[]; overflow: boolean }) => void;
	}) => {
		const stop = vi.fn();
		watch.starts.push({ paths: opts.paths, onChange: opts.onChange, stop });
		return stop;
	},
}));

const entry = (name: string, revision = "r1"): FileEntry => ({
	name,
	path: name,
	type: "file",
	size: 8,
	mtime: "2026-12-03T00:00:00Z",
	revision,
	hidden: false,
	ignored: false,
	redacted: false,
});

const disk: Record<string, { text: string; revision: string }> = {};

function read(path: string): FilesReadResult {
	const { text, revision } = disk[path];
	return {
		path,
		revision,
		size: text.length,
		offset: 0,
		length: text.length,
		eof: true,
		kind: "text",
		mime: "text/plain",
		encoding: "utf-8",
		content: text,
	};
}

beforeEach(async () => {
	// The strip of tabs is the wide layout; the phone switcher has its own test.
	await page.viewport(1100, 800);
	clearFileTabs();
	watch.starts.length = 0;
	for (const fn of Object.values(api)) fn.mockReset();
	disk["a.txt"] = { text: "alpha\n", revision: "a1" };
	disk["b.txt"] = { text: "bravo\n", revision: "b1" };
	api.listWorkspaceFiles.mockResolvedValue({
		path: ".",
		entries: [entry("a.txt", "a1"), entry("b.txt", "b1")],
		truncated: false,
	});
	api.workspaceFileStatus.mockResolvedValue({ isGitRepo: false, entries: [] });
	api.readWorkspaceFile.mockImplementation(async (_d: string, _w: string, path: string) =>
		read(path)
	);
	api.statWorkspaceFile.mockImplementation(async (_d: string, _w: string, path: string) => ({
		entry: entry(path, disk[path].revision),
	}));
	api.writeWorkspaceFile.mockImplementation(
		async (_d: string, _w: string, path: string, content: string) => {
			disk[path] = { text: content, revision: `${path}-saved` };
			return { entry: entry(path, disk[path].revision) };
		}
	);
});

const mount = () =>
	render(CodeFiles, { deviceId: "d", workspaceId: "ws", writable: true, watchable: true });

/** The tab strip is in the page twice (strip and phone switcher): the shown one. */
const shownTabs = (screen: Awaited<ReturnType<typeof render>>) =>
	Array.from(screen.baseElement.querySelectorAll<HTMLElement>('[data-testid="file-tab"]')).filter(
		(el) => el.offsetParent !== null
	);
const tabNamed = (screen: Awaited<ReturnType<typeof render>>, name: string) =>
	shownTabs(screen).find((el) => el.dataset.path === name);
const editorText = (screen: Awaited<ReturnType<typeof render>>) =>
	Array.from(screen.baseElement.querySelectorAll(".cm-content .cm-line"))
		.map((l) => l.textContent)
		.join("\n");

async function openFile(screen: Awaited<ReturnType<typeof render>>, name: string) {
	await screen.getByRole("button", { name, exact: true }).click();
	await expect.poll(() => tabNamed(screen, name)).toBeTruthy();
	await expect.poll(() => editorText(screen)).toContain(disk[name].text.trim());
}

async function typeInto(screen: Awaited<ReturnType<typeof render>>, text: string) {
	await screen.getByTestId("file-edit").click();
	await expect
		.poll(() => screen.baseElement.querySelector(".cm-content")?.getAttribute("contenteditable"))
		.toBe("true");
	await userEvent.click(screen.baseElement.querySelector(".cm-content") as HTMLElement);
	await userEvent.keyboard("{Control>}{End}{/Control}");
	await userEvent.keyboard(text);
}

const click = (el: Element | undefined | null) => {
	if (!el) throw new Error("no such element");
	return userEvent.click(el as HTMLElement);
};
const tabButton = (screen: Awaited<ReturnType<typeof render>>, name: string) =>
	tabNamed(screen, name)?.querySelector('[role="tab"]');
const tabClose = (screen: Awaited<ReturnType<typeof render>>, name: string) =>
	tabNamed(screen, name)?.querySelector('[data-testid="file-tab-close"]');

describe("tabs", () => {
	it("opens each file in its own tab, and a second pick of the same file shows its tab", async () => {
		const screen = await mount();
		await openFile(screen, "a.txt");
		await screen.getByRole("button", { name: "Back to files" }).click();
		await openFile(screen, "b.txt");
		expect(shownTabs(screen).map((t) => t.dataset.path)).toEqual(["a.txt", "b.txt"]);
		await click(tabButton(screen, "a.txt"));
		await expect.poll(() => editorText(screen)).toContain("alpha");
		await screen.getByRole("button", { name: "Back to files" }).click();
		await screen.getByRole("button", { name: "b.txt", exact: true }).click();
		expect(shownTabs(screen)).toHaveLength(2);
	});

	it("marks a tab with unsaved edits, and keeps the edits when another tab is shown and back", async () => {
		const screen = await mount();
		await openFile(screen, "a.txt");
		await screen.getByRole("button", { name: "Back to files" }).click();
		await openFile(screen, "b.txt");
		await typeInto(screen, "unsaved b");
		await expect.poll(() => tabNamed(screen, "b.txt")?.dataset.dirty).toBe("true");
		expect(tabNamed(screen, "a.txt")?.dataset.dirty).toBeUndefined();

		await click(tabButton(screen, "a.txt"));
		await expect.poll(() => editorText(screen)).toContain("alpha");
		expect(tabNamed(screen, "b.txt")?.dataset.dirty).toBe("true");
		await click(tabButton(screen, "b.txt"));
		await expect.poll(() => editorText(screen)).toContain("unsaved b");
		await expect.element(screen.getByTestId("file-dirty")).toMatchTextContent("Unsaved changes");
		// Nothing was written meanwhile.
		expect(api.writeWorkspaceFile).not.toHaveBeenCalled();
	});

	it("closes a clean tab at once, and shows the next one", async () => {
		const screen = await mount();
		await openFile(screen, "a.txt");
		await screen.getByRole("button", { name: "Back to files" }).click();
		await openFile(screen, "b.txt");
		await click(tabClose(screen, "b.txt"));
		expect(screen.baseElement.querySelector('[data-testid="tab-close-prompt"]')).toBeNull();
		await expect.poll(() => shownTabs(screen).map((t) => t.dataset.path)).toEqual(["a.txt"]);
		await expect.poll(() => editorText(screen)).toContain("alpha");
	});

	it("asks in the page before closing unsaved edits: keep editing, don't save, or save", async () => {
		const confirm = vi.fn(() => true);
		vi.stubGlobal("confirm", confirm);
		const screen = await mount();
		await openFile(screen, "a.txt");
		await typeInto(screen, "mine");

		await click(tabClose(screen, "a.txt"));
		const prompt = screen.getByTestId("tab-close-prompt");
		await expect.element(prompt).toBeVisible();
		await expect.element(prompt).toMatchTextContent("Save changes to a.txt?");
		await screen.getByTestId("tab-close-cancel").click();
		expect(shownTabs(screen)).toHaveLength(1);
		expect(editorText(screen)).toContain("mine");

		await click(tabClose(screen, "a.txt"));
		await screen.getByTestId("tab-close-discard").click();
		await expect.poll(() => shownTabs(screen)).toHaveLength(0);
		expect(api.writeWorkspaceFile).not.toHaveBeenCalled();

		await openFile(screen, "a.txt");
		await typeInto(screen, "kept");
		await click(tabClose(screen, "a.txt"));
		await screen.getByTestId("tab-close-save").click();
		await expect.poll(() => shownTabs(screen)).toHaveLength(0);
		expect(api.writeWorkspaceFile).toHaveBeenCalledWith("d", "ws", "a.txt", "alpha\nkept", "a1");
		// A page dialog never opened for any of it.
		expect(confirm).not.toHaveBeenCalled();
	});

	it("keeps the tab and says so when the save in the question finds the file changed on disk", async () => {
		const { FileConflictError } = await import("#lib/codeApi.ts");
		api.writeWorkspaceFile.mockRejectedValue(new FileConflictError("changed", "a2"));
		const screen = await mount();
		await openFile(screen, "a.txt");
		await typeInto(screen, "mine");
		await click(tabClose(screen, "a.txt"));
		await screen.getByTestId("tab-close-save").click();
		await expect
			.element(screen.getByTestId("tab-close-prompt"))
			.toMatchTextContent("This file changed on disk, so it was not saved.");
		expect(shownTabs(screen)).toHaveLength(1);
	});

	it("brings the tabs and the unsaved text back when the pane is shown again", async () => {
		const first = await mount();
		await openFile(first, "a.txt");
		await first.getByRole("button", { name: "Back to files" }).click();
		await openFile(first, "b.txt");
		await typeInto(first, "left unsaved");
		first.unmount();

		const second = await mount();
		await expect
			.poll(() => shownTabs(second).map((t) => t.dataset.path))
			.toEqual(["a.txt", "b.txt"]);
		await expect.poll(() => editorText(second)).toContain("left unsaved");
		expect(tabNamed(second, "b.txt")?.dataset.dirty).toBe("true");
		await expect.element(second.getByTestId("file-dirty")).toMatchTextContent("Unsaved changes");
	});

	it("per tab: a clean tab that changed on disk is read again when shown", async () => {
		const screen = await mount();
		await openFile(screen, "a.txt");
		await screen.getByRole("button", { name: "Back to files" }).click();
		await openFile(screen, "b.txt");
		await expect.poll(() => watch.starts.length).toBeGreaterThan(0);
		// a.txt changes while b.txt is shown.
		disk["a.txt"] = { text: "alpha rewritten\n", revision: "a2" };
		const lastWatch = () => watch.starts[watch.starts.length - 1];
		lastWatch().onChange({ paths: ["a.txt"], overflow: false });
		await expect.poll(() => api.statWorkspaceFile.mock.calls.length).toBeGreaterThan(0);
		await click(tabButton(screen, "a.txt"));
		await expect.poll(() => editorText(screen)).toContain("alpha rewritten");
	});

	it("per tab: unsaved edits in a tab that changed on disk meanwhile ask keep mine or load theirs when shown", async () => {
		const screen = await mount();
		await openFile(screen, "a.txt");
		await typeInto(screen, "mine");
		await screen.getByRole("button", { name: "Back to files" }).click();
		await openFile(screen, "b.txt");
		await expect.poll(() => watch.starts.length).toBeGreaterThan(0);
		disk["a.txt"] = { text: "the agent was here\n", revision: "a2" };
		watch.starts[watch.starts.length - 1].onChange({ paths: ["a.txt"], overflow: false });
		await click(tabButton(screen, "a.txt"));
		await expect.element(screen.getByTestId("file-changed-on-disk")).toBeVisible();
		// Nothing read over the edits.
		await expect.poll(() => editorText(screen)).toContain("mine");
		await screen.getByTestId("file-changed-load").click();
		await expect.poll(() => editorText(screen)).toContain("the agent was here");
		expect(api.writeWorkspaceFile).not.toHaveBeenCalled();
	});

	it("watches the folder of every open file, not only the shown one", async () => {
		disk["src/c.ts"] = { text: "c\n", revision: "c1" };
		api.findWorkspaceFiles.mockResolvedValue({ paths: ["src/c.ts"], truncated: false });
		const screen = await render(CodeFiles, {
			deviceId: "d",
			workspaceId: "ws",
			writable: true,
			watchable: true,
			searchable: true,
		});
		await openFile(screen, "a.txt");
		await screen.getByRole("button", { name: "Back to files" }).click();
		// c.ts is opened from a search, so its folder is never expanded in the tree.
		await userEvent.keyboard("{Control>}p{/Control}");
		await userEvent.keyboard("c.ts");
		await screen.getByTestId("search-file").click();
		await expect.poll(() => tabNamed(screen, "src/c.ts")).toBeTruthy();
		await expect.poll(() => editorText(screen)).toContain("c");
		await screen.getByRole("button", { name: "Back to files" }).click();
		await expect
			.poll(() => watch.starts[watch.starts.length - 1]?.paths.slice().sort())
			.toEqual([".", "src"]);
		// And a change there reaches the tab that is not shown.
		disk["src/c.ts"] = { text: "c changed\n", revision: "c2" };
		watch.starts[watch.starts.length - 1].onChange({ paths: ["src/c.ts"], overflow: false });
		await click(tabButton(screen, "src/c.ts"));
		await expect.poll(() => editorText(screen)).toContain("c changed");
	});

	it("on a phone the list of open files covers the viewer's toolbar, so every file can be closed", async () => {
		const screen = await mount();
		// Open both while wide: on a phone the way back to the tree is in the panel's own header.
		await openFile(screen, "a.txt");
		await screen.getByRole("button", { name: "Back to files" }).click();
		await openFile(screen, "b.txt");
		await page.viewport(390, 900);

		/** What a tap in the middle of the file's close button lands on. */
		const closeIsOnTop = (name: string) => {
			const close = tabClose(screen, name) as HTMLElement;
			const box = close.getBoundingClientRect();
			return close.contains(
				document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
			);
		};
		const switcher = screen.getByTestId("file-tabs-switcher");
		await switcher.click();
		await expect
			.poll(() => shownTabs(screen).map((t) => t.dataset.path))
			.toEqual(["a.txt", "b.txt"]);
		expect(closeIsOnTop("a.txt")).toBe(true);
		expect(closeIsOnTop("b.txt")).toBe(true);
		await click(tabClose(screen, "a.txt"));
		await expect.element(switcher).toMatchTextContent("1");

		// The only file left is the first row, right where the toolbar is.
		await switcher.click();
		await expect.poll(() => tabNamed(screen, "b.txt")).toBeTruthy();
		expect(closeIsOnTop("b.txt")).toBe(true);
		await click(tabClose(screen, "b.txt"));
		await expect.poll(() => switcher.query()).toBeNull();
	});

	it("on a phone the changed-on-disk notice puts its buttons under the text, not beside it", async () => {
		await page.viewport(390, 900);
		const screen = await mount();
		// The strip is hidden on a phone (the switcher is its stand-in), so open by the tree.
		await screen.getByRole("button", { name: "a.txt", exact: true }).click();
		await expect.poll(() => editorText(screen)).toContain("alpha");
		await typeInto(screen, "mine");
		await expect.poll(() => watch.starts.length).toBeGreaterThan(0);
		disk["a.txt"] = { text: "the agent was here\n", revision: "a2" };
		watch.starts[watch.starts.length - 1].onChange({ paths: ["a.txt"], overflow: false });
		const banner = screen.getByTestId("file-changed-on-disk");
		await expect.element(banner).toBeVisible();
		const text = banner.element().querySelector("span") as HTMLElement;
		const keep = screen.getByTestId("file-changed-keep").element().getBoundingClientRect();
		const load = screen.getByTestId("file-changed-load").element().getBoundingClientRect();
		const box = banner.element().getBoundingClientRect();
		// The text has the banner's whole width (it was squeezed into a column of ~100px).
		expect(text.getBoundingClientRect().width).toBeGreaterThan(box.width - 40);
		// Both buttons sit below the text, side by side, and fit the banner.
		expect(keep.top).toBeGreaterThanOrEqual(text.getBoundingClientRect().bottom - 1);
		expect(load.top).toBeGreaterThanOrEqual(text.getBoundingClientRect().bottom - 1);
		expect(keep.right).toBeLessThanOrEqual(box.right);
		expect(load.right).toBeLessThanOrEqual(box.right);
	});
});
