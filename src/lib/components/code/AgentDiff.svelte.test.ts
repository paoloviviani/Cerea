import AgentDiff from "./AgentDiff.svelte";
import { sidePane } from "$lib/stores/sidePane.svelte";
import { render } from "vitest-browser-svelte";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CodeChanges } from "$lib/types/CodeAgent";
import { computeHunks, pairKey } from "$lib/utils/diffHunks";

/**
 * The review's branch decisions are the real component's; the machine behind it
 * (the change list, files.read, files.write) is a controllable fake.
 */
const apiMock = vi.hoisted(() => ({
	getAgentChanges: vi.fn(),
	readWorkspaceFile: vi.fn(),
	writeWorkspaceFile: vi.fn(),
	deleteWorkspaceFile: vi.fn(),
	getReviewMarks: vi.fn(),
	saveReviewMark: vi.fn(),
}));

vi.mock("$lib/codeApi", () => ({
	CodeApiError: class CodeApiError extends Error {
		status: number;
		constructor(message: string, status: number) {
			super(message);
			this.name = "CodeApiError";
			this.status = status;
		}
	},
	FileConflictError: class FileConflictError extends Error {
		status = 409;
		revision: string | null;
		constructor(message: string, revision: string | null) {
			super(message);
			this.name = "FileConflictError";
			this.revision = revision;
		}
	},
	getAgentChanges: apiMock.getAgentChanges,
	readWorkspaceFile: apiMock.readWorkspaceFile,
	writeWorkspaceFile: apiMock.writeWorkspaceFile,
	deleteWorkspaceFile: apiMock.deleteWorkspaceFile,
	getReviewMarks: apiMock.getReviewMarks,
	saveReviewMark: apiMock.saveReviewMark,
}));

const OLD = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"].join("\n") + "\n";
const NEW = ["a", "B", "c", "d", "e", "f", "g", "h", "i", "j", "k", "L", "m"].join("\n") + "\n";

function changes(over: Partial<CodeChanges> = {}): CodeChanges {
	return {
		source: "git",
		scope: "turn",
		running: false,
		files: [
			{ path: "src/a.txt", oldText: OLD, newText: NEW, status: "modified" },
			{ path: "src/new.txt", oldText: "", newText: "x\n", status: "added" },
			{ path: "logo.png", oldText: "", newText: "(binary file)", status: "added", binary: true },
		],
		...over,
	};
}

function textRead(content: string, revision = "rev1") {
	return {
		path: "src/a.txt",
		revision,
		size: content.length,
		offset: 0,
		length: content.length,
		eof: true,
		kind: "text",
		mime: "text/plain",
		encoding: "utf-8",
		content,
	};
}

function mount(props: Record<string, unknown> = {}, over: Partial<CodeChanges> = {}) {
	apiMock.getAgentChanges.mockResolvedValue(changes(over));
	return render(AgentDiff, {
		deviceId: "d",
		agentId: "ag",
		workspaceId: "ws",
		messageId: "m1",
		saveBlocked: null,
		...props,
	});
}

async function openFile(screen: ReturnType<typeof render>, path: string) {
	const row = screen.baseElement.querySelector<HTMLElement>(
		`[data-testid="review-file"][data-path="${path}"]`
	);
	await expect
		.poll(() => row ?? screen.baseElement.querySelector(`[data-path="${path}"]`))
		.toBeTruthy();
	screen.baseElement
		.querySelector<HTMLElement>(`[data-testid="review-file"][data-path="${path}"]`)
		?.click();
	await expect
		.poll(() => screen.baseElement.querySelector('[data-testid="review-file-view"]'))
		.toBeTruthy();
}

beforeEach(() => {
	apiMock.getAgentChanges.mockReset();
	apiMock.readWorkspaceFile.mockReset();
	apiMock.writeWorkspaceFile.mockReset();
	apiMock.deleteWorkspaceFile.mockReset();
	apiMock.getReviewMarks.mockReset().mockResolvedValue({ marks: {} });
	apiMock.saveReviewMark.mockReset().mockResolvedValue(undefined);
	try {
		localStorage.clear();
	} catch {
		/* none */
	}
});

describe("AgentDiff review list", () => {
	it("asks for the turn's changes and lists each file with its counts", async () => {
		const screen = mount();
		await expect.element(screen.getByTestId("review-files")).toBeVisible();
		expect(apiMock.getAgentChanges).toHaveBeenCalledWith("d", "ag", "m1");
		const rows = screen.baseElement.querySelectorAll('[data-testid="review-file"]');
		expect(rows).toHaveLength(3);
		expect(rows[0].textContent).toContain("src/a.txt");
		expect(rows[0].textContent).toContain("+3");
		expect(rows[0].textContent).toContain("−2");
	});

	it("says where the list comes from when it is not a turn's git snapshot", async () => {
		const events = mount({}, { source: "events", scope: "session" });
		await expect
			.element(events.getByTestId("review-note"))
			.toHaveTextContent(/not a git repository/);
		const legacy = mount({}, { source: "uncommitted", scope: "workspace", legacy: true });
		await expect
			.element(legacy.getByTestId("review-note").last())
			.toHaveTextContent(/Update galopin/);
	});
});

describe("AgentDiff inside the phone pane", () => {
	it("registers one file open as a step back to the list, and the sheet stays inside the pane", async () => {
		const screen = mount();
		await expect.element(screen.getByTestId("review-files")).toBeVisible();
		expect(sidePane.viewBack).toBeNull();
		await openFile(screen, "src/a.txt");
		await expect.poll(() => sidePane.viewBack).not.toBeNull();
		const sheet = screen.getByTestId("review-file-view").element();
		expect(getComputedStyle(sheet).position).toBe("absolute");
		sidePane.back();
		await expect.element(screen.getByTestId("review-files")).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="review-file-view"]')).toBeNull();
		await expect.poll(() => sidePane.viewBack).toBeNull();
	});
});

describe("AgentDiff list at phone width", () => {
	it("shows a short file name in full beside a status badge at 390 px", async () => {
		const { page: browserPage } = await import("@vitest/browser/context");
		await browserPage.viewport(390, 900);
		// (the list is laid out for the drawer; see the width set below)
		apiMock.getReviewMarks.mockResolvedValue({
			marks: {
				"a.txt": {
					pair: pairKey(OLD, NEW),
					kept: false,
					deleted: false,
					keptHunks: [],
					reverted: [computeHunks(OLD, NEW)[0].key],
				},
			},
		});
		const screen = mount(
			{},
			{ files: [{ path: "a.txt", oldText: OLD, newText: NEW, status: "modified" }] }
		);
		// The phone's drawer is about 85% of the screen: 300px of list.
		(screen.container as HTMLElement).style.width = "300px";
		await expect.element(screen.getByTestId("review-file-state")).toBeVisible();
		const name = screen.baseElement.querySelector<HTMLElement>(
			'[data-testid="review-file-name"]'
		) as HTMLElement;
		expect(name.textContent).toBe("a.txt");
		// Not cut: the name's own box shows all of its text.
		expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
		expect(name.getBoundingClientRect().width).toBeGreaterThan(30);
	});
});

describe("AgentDiff revert", () => {
	it("reverts one hunk by writing the rebuilt file with the revision it read, and shows it reverted", async () => {
		apiMock.readWorkspaceFile.mockResolvedValue(textRead(NEW, "rev9"));
		apiMock.writeWorkspaceFile.mockResolvedValue({ entry: {} });
		const screen = mount();
		await openFile(screen, "src/a.txt");
		const hunks = screen.baseElement.querySelectorAll('[data-testid="review-hunk"]');
		expect(hunks).toHaveLength(2);
		// Nothing was written by merely opening and looking.
		expect(apiMock.writeWorkspaceFile).not.toHaveBeenCalled();
		hunks[0].querySelector<HTMLElement>('[data-testid="review-revert-hunk"]')?.click();
		await expect.poll(() => apiMock.writeWorkspaceFile.mock.calls.length).toBe(1);
		const [device, ws, path, content, base] = apiMock.writeWorkspaceFile.mock.calls[0];
		expect([device, ws, path, base]).toEqual(["d", "ws", "src/a.txt", "rev9"]);
		expect(content).toBe(
			["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "L", "m"].join("\n") + "\n"
		);
		await expect
			.poll(() =>
				screen.baseElement
					.querySelector('[data-testid="review-hunk"][data-index="0"]')
					?.getAttribute("data-reverted")
			)
			.toBe("true");
		expect(
			screen.baseElement.querySelector('[data-testid="review-open-state"]')?.textContent
		).toMatch(/Partly reverted/);
	});

	it("reverting the whole file writes the old text exactly", async () => {
		apiMock.readWorkspaceFile.mockResolvedValue(textRead(NEW));
		apiMock.writeWorkspaceFile.mockResolvedValue({ entry: {} });
		const screen = mount();
		await openFile(screen, "src/a.txt");
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-revert-file"]')?.click();
		await expect.poll(() => apiMock.writeWorkspaceFile.mock.calls.length).toBe(1);
		expect(apiMock.writeWorkspaceFile.mock.calls[0][3]).toBe(OLD);
	});

	it("a file changed since the review loaded is a conflict: nothing is written", async () => {
		apiMock.readWorkspaceFile.mockResolvedValue(textRead(NEW + "someone else's line\n"));
		const screen = mount();
		await openFile(screen, "src/a.txt");
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-revert-file"]')?.click();
		await expect.element(screen.getByTestId("review-conflict")).toBeVisible();
		await expect
			.element(screen.getByTestId("review-conflict"))
			.toHaveTextContent(/nothing was reverted/);
		expect(apiMock.writeWorkspaceFile).not.toHaveBeenCalled();
	});

	it("a write that loses the race (files.write conflict) is the same message, never an overwrite", async () => {
		const { FileConflictError } = await import("$lib/codeApi");
		apiMock.readWorkspaceFile.mockResolvedValue(textRead(NEW));
		apiMock.writeWorkspaceFile.mockRejectedValue(new FileConflictError("changed", "rev2"));
		const screen = mount();
		await openFile(screen, "src/a.txt");
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-revert-file"]')?.click();
		await expect.element(screen.getByTestId("review-conflict")).toBeVisible();
		expect(apiMock.writeWorkspaceFile).toHaveBeenCalledTimes(1);
		expect(screen.baseElement.querySelector('[data-testid="review-open-state"]')).toBeNull();
	});

	it("is offered nowhere when writing is off, and says why", async () => {
		const screen = mount({ saveBlocked: "policy" });
		await expect
			.element(screen.getByTestId("review-write-off"))
			.toHaveTextContent(/allow-file-write/);
		await openFile(screen, "src/a.txt");
		expect(screen.baseElement.querySelector('[data-testid="review-revert-file"]')).toBeNull();
		expect(screen.baseElement.querySelector('[data-testid="review-revert-hunk"]')).toBeNull();
		// Keep is only a mark: still there.
		expect(screen.baseElement.querySelector('[data-testid="review-keep-file"]')).not.toBeNull();
	});

	it("reverting a file the agent created asks first, then deletes it against the revision read", async () => {
		apiMock.readWorkspaceFile.mockResolvedValue({
			...textRead("x\n", "revN"),
			path: "src/new.txt",
		});
		apiMock.deleteWorkspaceFile.mockResolvedValue(undefined);
		const screen = mount({ deleteSupported: true });
		await openFile(screen, "src/new.txt");
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-revert-file"]')?.click();
		await expect
			.element(screen.getByTestId("review-delete-confirm"))
			.toHaveTextContent(
				"Delete src/new.txt from the computer? The agent created it in this turn."
			);
		// Nothing is deleted by asking.
		expect(apiMock.deleteWorkspaceFile).not.toHaveBeenCalled();
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-delete-go"]')?.click();
		await expect.poll(() => apiMock.deleteWorkspaceFile.mock.calls.length).toBe(1);
		expect(apiMock.deleteWorkspaceFile).toHaveBeenCalledWith("d", "ws", "src/new.txt", "revN");
		await expect
			.poll(
				() => screen.baseElement.querySelector('[data-testid="review-open-state"]')?.textContent
			)
			.toMatch(/Reverted/);
		expect(apiMock.saveReviewMark).toHaveBeenCalledWith(
			"d",
			"ag",
			"m1",
			"src/new.txt",
			expect.objectContaining({ deleted: true })
		);
	});

	it("Cancel leaves the created file alone, and a changed file is a conflict, not a delete", async () => {
		apiMock.readWorkspaceFile.mockResolvedValue({ ...textRead("changed\n"), path: "src/new.txt" });
		const screen = mount({ deleteSupported: true });
		await openFile(screen, "src/new.txt");
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-revert-file"]')?.click();
		await expect.element(screen.getByTestId("review-delete-confirm")).toBeVisible();
		(screen.getByText("Cancel").element() as HTMLElement).click();
		expect(apiMock.deleteWorkspaceFile).not.toHaveBeenCalled();
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-revert-file"]')?.click();
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-delete-go"]')?.click();
		await expect.element(screen.getByTestId("review-conflict")).toBeVisible();
		expect(apiMock.deleteWorkspaceFile).not.toHaveBeenCalled();
	});

	it("a galopin without files.delete explains instead of offering to delete", async () => {
		const screen = mount();
		await openFile(screen, "src/new.txt");
		expect(screen.baseElement.querySelector('[data-testid="review-revert-file"]')).toBeNull();
		await expect
			.element(screen.getByTestId("review-delete-old"))
			.toHaveTextContent(/Update galopin/);
	});

	it("a file that is not text cannot be reverted", async () => {
		const screen = mount({ deleteSupported: true });
		await openFile(screen, "logo.png");
		expect(screen.baseElement.querySelector('[data-testid="review-revert-file"]')).toBeNull();
		expect(screen.baseElement.querySelectorAll('[data-testid="review-hunk"]')).toHaveLength(0);
	});
});

describe("AgentDiff keep and ask", () => {
	it("Keep marks a file as reviewed, saved to Cerea and not to this browser, without touching the machine", async () => {
		const screen = mount();
		await openFile(screen, "src/a.txt");
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-keep-file"]')?.click();
		await expect
			.poll(
				() => screen.baseElement.querySelector('[data-testid="review-open-state"]')?.textContent
			)
			.toMatch(/Kept/);
		expect(apiMock.readWorkspaceFile).not.toHaveBeenCalled();
		expect(apiMock.writeWorkspaceFile).not.toHaveBeenCalled();
		expect(apiMock.saveReviewMark).toHaveBeenCalledWith(
			"d",
			"ag",
			"m1",
			"src/a.txt",
			expect.objectContaining({ kept: true, deleted: false })
		);
		expect(localStorage.getItem("cerea:review:d:ag:m1")).toBeNull();
	});

	it("marks made elsewhere come with a fresh load: kept, and a reverted hunk shown reverted", async () => {
		const hunks = computeHunks(OLD, NEW);
		apiMock.getReviewMarks.mockResolvedValue({
			marks: {
				"src/a.txt": {
					pair: pairKey(OLD, NEW),
					kept: false,
					deleted: false,
					keptHunks: [],
					reverted: [hunks[0].key],
				},
				"src/new.txt": {
					pair: pairKey("", "x\n"),
					kept: true,
					deleted: false,
					keptHunks: [],
					reverted: [],
				},
			},
		});
		const screen = mount();
		await expect.element(screen.getByTestId("review-files")).toBeVisible();
		expect(apiMock.getReviewMarks).toHaveBeenCalledWith("d", "ag", "m1");
		const rows = [...screen.baseElement.querySelectorAll('[data-testid="review-file"]')];
		expect(rows[0].textContent).toContain("Partly reverted");
		expect(rows[1].textContent).toContain("Kept");
		await openFile(screen, "src/a.txt");
		expect(
			screen.baseElement
				.querySelector('[data-testid="review-hunk"][data-index="0"]')
				?.getAttribute("data-reverted")
		).toBe("true");
		expect(
			screen.baseElement
				.querySelector('[data-testid="review-hunk"][data-index="1"]')
				?.getAttribute("data-reverted")
		).toBeNull();
	});

	it("a mark made against a different diff does not apply", async () => {
		apiMock.getReviewMarks.mockResolvedValue({
			marks: {
				"src/a.txt": {
					pair: "other",
					kept: true,
					deleted: false,
					keptHunks: [],
					reverted: ["gone"],
				},
			},
		});
		const screen = mount();
		await expect.element(screen.getByTestId("review-files")).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="review-file-state"]')).toBeNull();
	});

	it("still works, and says so, when the marks cannot be saved", async () => {
		apiMock.saveReviewMark.mockRejectedValue(new Error("down"));
		const screen = mount();
		await openFile(screen, "src/a.txt");
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-keep-file"]')?.click();
		await expect.element(screen.getByTestId("review-marks-failed")).toBeVisible();
	});

	it("selected lines become a quoted block for the composer, not a sent message", async () => {
		const onask = vi.fn();
		const screen = mount({ onask });
		await openFile(screen, "src/a.txt");
		const lines = [
			...screen.baseElement.querySelectorAll<HTMLElement>(
				'[data-testid="review-hunk"][data-index="1"] .dl'
			),
		];
		const range = document.createRange();
		range.setStartBefore(lines[1]);
		range.setEndAfter(lines[2]);
		const sel = document.getSelection();
		sel?.removeAllRanges();
		sel?.addRange(range);
		await expect.element(screen.getByTestId("review-ask")).toBeVisible();
		screen.baseElement.querySelector<HTMLElement>('[data-testid="review-ask"]')?.click();
		expect(onask).toHaveBeenCalledTimes(1);
		const quote = onask.mock.calls[0][0] as string;
		expect(quote).toMatch(/^`src\/a\.txt:\d+(-\d+)?`/);
		expect(quote).toContain("```");
		expect(quote.endsWith("\n\n")).toBe(true);
	});
});
