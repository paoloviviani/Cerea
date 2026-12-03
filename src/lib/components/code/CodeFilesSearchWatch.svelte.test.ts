import { clearFileTabs } from "$lib/stores/codeFileTabs";
import CodeFiles from "./CodeFiles.svelte";
import { render } from "vitest-browser-svelte";
import { userEvent } from "@vitest/browser/context";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FileEntry, FilesReadResult } from "$lib/types/machineProtocol";
import { FileConflictError } from "$lib/codeApi";

/**
 * Quick open, search in files and the live refresh inside the explorer
 * (ADR 0135). The machine is a controllable fake; the watch stream is
 * replaced by a handle the test pushes changes into.
 */
const api = vi.hoisted(() => ({
	listWorkspaceFiles: vi.fn(),
	readWorkspaceFile: vi.fn(),
	statWorkspaceFile: vi.fn(),
	workspaceFileStatus: vi.fn(),
	writeWorkspaceFile: vi.fn(),
	findWorkspaceFiles: vi.fn(),
	grepWorkspaceFiles: vi.fn(),
}));
const watch = vi.hoisted(() => ({
	starts: [] as Array<{
		paths: string[];
		onChange: (c: { paths: string[]; overflow: boolean }) => void;
		onOpen?: () => void;
		stop: ReturnType<typeof vi.fn>;
	}>,
}));

vi.mock("$lib/codeApi", () => ({
	CodeApiError: class CodeApiError extends Error {
		status = 500;
	},
	FileConflictError: class FileConflictError extends Error {
		revision: string | null = null;
	},
	...api,
	uploadWorkspaceFile: vi.fn(),
	// The git panel has its own spec: CodeGitPanel.svelte.test.ts.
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
vi.mock("$lib/utils/codeFileWatch", () => ({
	watchWorkspaceFiles: (options: {
		paths: string[];
		onChange: (c: { paths: string[]; overflow: boolean }) => void;
		onOpen?: () => void;
	}) => {
		const stop = vi.fn();
		watch.starts.push({ ...options, stop });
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

const text = (path: string, content: string, revision: string): FilesReadResult => ({
	path,
	revision,
	size: content.length,
	offset: 0,
	length: content.length,
	eof: true,
	kind: "text",
	mime: "text/plain",
	encoding: "utf-8",
	content,
});

function mount(
	props: Partial<{ searchable: boolean; watchable: boolean; writable: boolean }> = {}
) {
	api.listWorkspaceFiles.mockResolvedValue({
		path: ".",
		entries: [entry("notes.txt")],
		truncated: false,
	});
	api.workspaceFileStatus.mockResolvedValue({ isGitRepo: false, entries: [] });
	const screen = render(CodeFiles, {
		deviceId: "d",
		workspaceId: "ws",
		searchable: props.searchable ?? true,
		watchable: props.watchable ?? true,
		writable: props.writable ?? false,
	});
	// The pane gives the explorer a height; the sheet fills it.
	(screen.container as HTMLElement).style.height = "640px";
	return screen;
}

beforeEach(() => {
	clearFileTabs();
	for (const fn of Object.values(api)) fn.mockReset();
	watch.starts.length = 0;
});

const lastWatch = () => watch.starts[watch.starts.length - 1];

describe("quick open and search in the explorer", () => {
	it("Ctrl+P opens quick open, and picking a file opens it", async () => {
		api.findWorkspaceFiles.mockResolvedValue({ paths: ["notes.txt"], truncated: false });
		api.statWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt") });
		api.readWorkspaceFile.mockResolvedValue(text("notes.txt", "hello there", "r1"));
		const screen = mount();
		await expect.element(screen.getByRole("button", { name: /^notes\.txt/ })).toBeVisible();
		await userEvent.keyboard("{Control>}p{/Control}");
		await expect.element(screen.getByTestId("file-search")).toBeVisible();
		await userEvent.keyboard("note");
		await expect.element(screen.getByTestId("search-file")).toBeVisible();
		await screen.getByTestId("search-file").click();
		await expect.element(screen.getByTestId("file-viewer")).toHaveTextContent("hello there");
		expect(screen.baseElement.querySelector('[data-testid="file-search"]')).toBeNull();
	});

	it("a text hit opens the file with that line marked", async () => {
		api.grepWorkspaceFiles.mockResolvedValue({
			matches: [{ path: "notes.txt", line: 2, column: 1, text: "second" }],
			truncated: false,
			engine: "git",
		});
		api.statWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt") });
		api.readWorkspaceFile.mockResolvedValue(text("notes.txt", "first\nsecond\nthird", "r1"));
		const screen = mount();
		await expect.element(screen.getByRole("button", { name: /^notes\.txt/ })).toBeVisible();
		await userEvent.keyboard("{Control>}{Shift>}f{/Shift}{/Control}");
		await screen.getByTestId("search-input").fill("second");
		await expect.element(screen.getByTestId("search-hit")).toBeVisible();
		await screen.getByTestId("search-hit").click();
		await expect
			.poll(() => screen.baseElement.querySelector(".cm-hit-line")?.textContent)
			.toBe("second");
	});

	it("without fileSearch the button says to update galopin, and Ctrl+P is left to the browser", async () => {
		const screen = mount({ searchable: false });
		await expect.element(screen.getByRole("button", { name: /^notes\.txt/ })).toBeVisible();
		const printed = new KeyboardEvent("keydown", { key: "p", ctrlKey: true, cancelable: true });
		window.dispatchEvent(printed);
		expect(printed.defaultPrevented).toBe(false);
		await screen.getByTestId("file-search-open").click();
		await expect
			.element(screen.getByTestId("search-unsupported"))
			.toHaveTextContent("Update galopin on this computer to search.");
	});
});

describe("live refresh", () => {
	it("watches the folders in view only with the capability", async () => {
		const off = mount({ watchable: false });
		await expect.element(off.getByRole("button", { name: /^notes\.txt/ })).toBeVisible();
		await new Promise((r) => setTimeout(r, 500));
		expect(watch.starts).toHaveLength(0);
		off.unmount();

		const on = mount();
		await expect.element(on.getByRole("button", { name: /^notes\.txt/ })).toBeVisible();
		await expect.poll(() => watch.starts.length).toBe(1);
		expect(lastWatch().paths).toEqual(["."]);
		on.unmount();
		expect(lastWatch().stop).toHaveBeenCalled();
	});

	it("lists the changed folder again, and nothing else", async () => {
		const screen = mount();
		await expect.element(screen.getByRole("button", { name: /^notes\.txt/ })).toBeVisible();
		await expect.poll(() => watch.starts.length).toBe(1);
		const lists = api.listWorkspaceFiles.mock.calls.length;
		api.listWorkspaceFiles.mockResolvedValue({
			path: ".",
			entries: [entry("notes.txt"), entry("made-by-agent.txt")],
			truncated: false,
		});
		lastWatch().onChange({ paths: ["made-by-agent.txt"], overflow: false });
		await expect.element(screen.getByRole("button", { name: /^made-by-agent\.txt/ })).toBeVisible();
		expect(api.listWorkspaceFiles.mock.calls.length).toBe(lists + 1);
	});

	it("re-reads the open file when it changed on disk and holds no edits", async () => {
		api.statWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt", "r2") });
		api.readWorkspaceFile.mockResolvedValueOnce(text("notes.txt", "version one", "r1"));
		const screen = mount();
		await screen.getByRole("button", { name: /^notes\.txt/ }).click();
		await expect.element(screen.getByTestId("file-viewer")).toHaveTextContent("version one");
		await expect.poll(() => watch.starts.length).toBeGreaterThan(0);

		api.readWorkspaceFile.mockResolvedValue(text("notes.txt", "version two", "r2"));
		lastWatch().onChange({ paths: ["notes.txt"], overflow: false });
		await expect.element(screen.getByTestId("file-viewer")).toHaveTextContent("version two");
		expect(screen.baseElement.querySelector('[data-testid="file-changed-on-disk"]')).toBeNull();
	});

	it("ignores a notice for a file that did not really change (its own save)", async () => {
		api.statWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt", "r1") });
		api.readWorkspaceFile.mockResolvedValue(text("notes.txt", "same", "r1"));
		const screen = mount();
		await screen.getByRole("button", { name: /^notes\.txt/ }).click();
		await expect.element(screen.getByTestId("file-viewer")).toHaveTextContent("same");
		await expect.poll(() => watch.starts.length).toBeGreaterThan(0);
		const reads = api.readWorkspaceFile.mock.calls.length;
		lastWatch().onChange({ paths: ["notes.txt"], overflow: false });
		await expect.poll(() => api.statWorkspaceFile.mock.calls.length).toBeGreaterThan(0);
		await new Promise((r) => setTimeout(r, 200));
		expect(api.readWorkspaceFile.mock.calls.length).toBe(reads);
	});

	describe("a file with unsaved edits that changed on disk", () => {
		async function editAndChange(screen: ReturnType<typeof render>) {
			api.statWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt", "r2") });
			api.readWorkspaceFile.mockResolvedValueOnce(text("notes.txt", "mine", "r1"));
			await screen.getByRole("button", { name: /^notes\.txt/ }).click();
			await expect.element(screen.getByTestId("file-viewer")).toHaveTextContent("mine");
			await screen.getByTestId("file-edit").click();
			await expect
				.poll(() =>
					screen.baseElement.querySelector(".cm-content")?.getAttribute("contenteditable")
				)
				.toBe("true");
			(screen.baseElement.querySelector(".cm-content") as HTMLElement).focus();
			await userEvent.keyboard("{Control>}{End}{/Control}");
			await userEvent.keyboard(" edited");
			await expect.element(screen.getByTestId("file-dirty")).toHaveTextContent("Unsaved changes");
			await expect.poll(() => watch.starts.length).toBeGreaterThan(0);
			lastWatch().onChange({ paths: ["notes.txt"], overflow: false });
			await expect.element(screen.getByTestId("file-changed-on-disk")).toBeVisible();
		}

		it("asks, never reading over the edits", async () => {
			const screen = mount({ writable: true });
			await editAndChange(screen);
			expect(api.readWorkspaceFile).toHaveBeenCalledTimes(1);
			expect(screen.baseElement.querySelector(".cm-content")?.textContent).toBe("mine edited");
		});

		it("a save that then conflicts is answered by the editor's own bar, not two", async () => {
			api.writeWorkspaceFile.mockRejectedValue(new FileConflictError("changed", "r2"));
			const screen = mount({ writable: true });
			await editAndChange(screen);
			await screen.getByTestId("file-save").click();
			await expect.element(screen.getByTestId("file-conflict")).toBeVisible();
			expect(screen.baseElement.querySelector('[data-testid="file-changed-on-disk"]')).toBeNull();
		});

		it("a notice that arrives after the conflict, then Overwrite: the editor stays in edit mode", async () => {
			// The agent's write is announced after the save already conflicted; the
			// editor's own bar is the answer, and Overwrite must not turn into "Load theirs".
			api.statWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt", "r1") });
			api.writeWorkspaceFile.mockRejectedValueOnce(new FileConflictError("changed", "r2"));
			api.writeWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt", "r3") });
			const screen = mount({ writable: true });
			api.readWorkspaceFile.mockResolvedValueOnce(text("notes.txt", "mine", "r1"));
			await screen.getByRole("button", { name: /^notes\.txt/ }).click();
			await expect.element(screen.getByTestId("file-viewer")).toHaveTextContent("mine");
			await screen.getByTestId("file-edit").click();
			await expect
				.poll(() =>
					screen.baseElement.querySelector(".cm-content")?.getAttribute("contenteditable")
				)
				.toBe("true");
			(screen.baseElement.querySelector(".cm-content") as HTMLElement).focus();
			await userEvent.keyboard("{Control>}{End}{/Control}");
			await userEvent.keyboard(" edited");
			await screen.getByTestId("file-save").click();
			await expect.element(screen.getByTestId("file-conflict")).toBeVisible();

			await expect.poll(() => watch.starts.length).toBeGreaterThan(0);
			api.statWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt", "r2") });
			const stats = api.statWorkspaceFile.mock.calls.length;
			lastWatch().onChange({ paths: ["notes.txt"], overflow: false });
			await expect.poll(() => api.statWorkspaceFile.mock.calls.length).toBeGreaterThan(stats);
			await new Promise((r) => setTimeout(r, 100));

			const reads = api.readWorkspaceFile.mock.calls.length;
			await screen.getByTestId("file-conflict-overwrite").click();
			await expect.poll(() => api.writeWorkspaceFile.mock.calls.length).toBe(2);
			await new Promise((r) => setTimeout(r, 300));
			expect(api.readWorkspaceFile.mock.calls.length).toBe(reads);
			expect(screen.baseElement.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe(
				"true"
			);
			expect(screen.baseElement.querySelector(".cm-content")?.textContent).toBe("mine edited");
		});

		it("Keep mine keeps the edits and saves over what is on disk now", async () => {
			api.writeWorkspaceFile.mockResolvedValue({ entry: entry("notes.txt", "r3") });
			const screen = mount({ writable: true });
			await editAndChange(screen);
			await screen.getByTestId("file-changed-keep").click();
			expect(screen.baseElement.querySelector('[data-testid="file-changed-on-disk"]')).toBeNull();
			await screen.getByTestId("file-save").click();
			await expect.poll(() => api.writeWorkspaceFile.mock.calls.length).toBe(1);
			// Saved against the revision on disk now (r2), not the one it was read at.
			expect(api.writeWorkspaceFile.mock.calls[0]).toEqual([
				"d",
				"ws",
				"notes.txt",
				"mine edited",
				"r2",
			]);
		});

		it("Load theirs drops the edits and shows the file on disk", async () => {
			const screen = mount({ writable: true });
			await editAndChange(screen);
			api.readWorkspaceFile.mockResolvedValue(text("notes.txt", "theirs", "r2"));
			await screen.getByTestId("file-changed-load").click();
			await expect.element(screen.getByTestId("file-viewer")).toHaveTextContent("theirs");
			expect(screen.baseElement.querySelector('[data-testid="file-changed-on-disk"]')).toBeNull();
			expect(api.writeWorkspaceFile).not.toHaveBeenCalled();
		});
	});
});
