/**
 * The project page's Project files section (ADR 0137): one list of files with
 * their state (preparing, searchable, failed with the reason), who added each,
 * Pin and Remove only where the viewer may, the quota and the pinned-text bar,
 * and polling while a file is still being read.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { page } from "@vitest/browser/context";

import ProjectFilesSection from "./ProjectFilesSection.svelte";
import { renderWithApp } from "$lib/components/__tests__/renderWithApp";
import type { ProjectFilesPage, ProjectFileView } from "$lib/types/ProjectFile";

const PROJECT = "691111111111111111111aaa";
const ROOT = `/api/v2/projects/${PROJECT}/documents`;

let files: ProjectFileView[] = [];
let calls: { url: string; method: string; body?: unknown }[] = [];

function file(id: string, name: string, extra: Partial<ProjectFileView> = {}): ProjectFileView {
	return {
		id,
		name,
		mime: "text/plain",
		bytes: 100,
		chars: 100,
		status: "ready",
		error: null,
		hasText: true,
		pinned: false,
		origin: "upload",
		addedBy: "Olga Owner",
		mine: false,
		canManage: true,
		createdAt: "2026-12-01T10:00:00.000Z",
		...extra,
	};
}

const pageOf = (): ProjectFilesPage => ({
	documents: files,
	usedChars: files.reduce((sum, f) => sum + (f.pinned ? f.chars : 0), 0),
	count: files.length,
	maxFiles: 200,
	maxFileMb: 20,
});

function installFetch(onPatch?: (row: ProjectFileView) => Response | undefined) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
			const method = init?.method ?? "GET";
			const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });
			if (url.endsWith(ROOT) && method === "GET") return Response.json({ data: pageOf() });
			if (url.includes("/past-chats")) return new Response("null", { status: 404 });
			const match = url.match(/\/documents\/([0-9a-f]{24})(\/retry)?$/);
			const row = match && files.find((entry) => entry.id === match[1]);
			if (row && method === "PATCH") {
				const refused = onPatch?.(row);
				if (refused) return refused;
				row.pinned = body.pinned;
				return Response.json({ data: row });
			}
			if (row && method === "DELETE") {
				files = files.filter((entry) => entry.id !== row.id);
				return new Response(null, { status: 204 });
			}
			if (row && match?.[2] && method === "POST") {
				row.status = "pending";
				row.error = null;
				return Response.json({ data: row });
			}
			return new Response("null", { status: 404 });
		})
	);
}

const shown = (text: string) => page.getByText(text, { exact: false }).elements().length > 0;
const mount = () => {
	document.body.innerHTML = "";
	renderWithApp(ProjectFilesSection, { projectId: PROJECT, showIndex: false });
};

describe("ProjectFilesSection", () => {
	beforeEach(() => {
		calls = [];
		files = [
			file("691111111111111111111111", "style-guide.md", { pinned: true, chars: 1200, mine: true }),
			file("691111111111111111111112", "contract.pdf", {
				addedBy: "Carlo Colleague",
				canManage: false,
				chars: 5000,
			}),
			file("691111111111111111111113", "scan.pdf", {
				status: "failed",
				error: "The PDF has no text layer.",
				hasText: false,
				chars: 0,
			}),
			file("691111111111111111111114", "notes.txt", {
				status: "failed",
				error: "No search model is set up yet.",
				hasText: true,
			}),
		];
		installFetch();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("lists the files with their state, who added them, the quota and the pinned total", async () => {
		mount();
		await vi.waitFor(() => expect(shown("style-guide.md")).toBe(true));
		expect(shown("Project files (4)")).toBe(true);
		expect(shown("4 of 200 files")).toBe(true);
		expect(shown("Up to 200 files, 20 MB each")).toBe(true);
		expect(shown("Pinned: 1,200 of 100,000 characters")).toBe(true);
		expect(shown("added by you")).toBe(true);
		expect(shown("added by Carlo Colleague")).toBe(true);
		expect(document.querySelectorAll('[data-testid="project-file-pinned"]')).toHaveLength(1);
		// A file that could not be read says why, and that nothing can pin it; one that was read can.
		expect(shown("The PDF has no text layer. The chats here cannot search it.")).toBe(true);
		expect(
			shown(
				"No search model is set up yet. The chats here cannot search it, but you can still pin it."
			)
		).toBe(true);
		expect(page.getByRole("button", { name: "Pin scan.pdf" }).element()).toHaveProperty(
			"disabled",
			true
		);
		expect(page.getByRole("button", { name: "Pin notes.txt" }).element()).toHaveProperty(
			"disabled",
			false
		);
	});

	it("says a file was added by the assistant, in whose chat, with the chat's link for its member", async () => {
		files = [
			file("691111111111111111111121", "Decision record.md", {
				origin: "assistant",
				mine: true,
				addedBy: "Olga Owner",
				chatId: "691111111111111111111bbb",
			}),
			file("691111111111111111111122", "Glossary.md", {
				origin: "assistant",
				mine: false,
				addedBy: "Carlo Colleague",
			}),
		];
		mount();
		await vi.waitFor(() => expect(shown("Decision record.md")).toBe(true));
		expect(shown("added by the assistant in your chat")).toBe(true);
		expect(shown("added by the assistant in Carlo Colleague’s chat")).toBe(true);
		// Only the member whose chat it was is given a link to it.
		const links = [...document.querySelectorAll("a")].filter((a) =>
			a.getAttribute("href")?.includes("/conversation/")
		);
		expect(links).toHaveLength(1);
		expect(links[0].getAttribute("href")).toMatch(/\/conversation\/691111111111111111111bbb$/);
	});

	it("offers Pin, Unpin, Retry and Remove only where the viewer may", async () => {
		mount();
		await vi.waitFor(() => expect(shown("contract.pdf")).toBe(true));
		// contract.pdf is somebody else's: no buttons at all for the viewer.
		expect(page.getByRole("button", { name: "Pin contract.pdf" }).elements()).toHaveLength(0);
		expect(page.getByRole("button", { name: "Remove contract.pdf" }).elements()).toHaveLength(0);
		expect(page.getByRole("button", { name: "Unpin style-guide.md" }).elements()).toHaveLength(1);
		expect(page.getByRole("button", { name: "Remove style-guide.md" }).elements()).toHaveLength(1);
		expect(page.getByRole("button", { name: "Retry scan.pdf" }).elements()).toHaveLength(1);
		expect(page.getByRole("button", { name: "Retry style-guide.md" }).elements()).toHaveLength(0);
	});

	it("pins and unpins through the file's route, and the bar follows", async () => {
		mount();
		await vi.waitFor(() => expect(shown("notes.txt")).toBe(true));
		await page.getByRole("button", { name: "Pin notes.txt" }).click();
		await vi.waitFor(() => expect(shown("Pinned: 1,300 of 100,000 characters")).toBe(true));
		expect(
			calls.some(
				(c) =>
					c.method === "PATCH" &&
					c.url.endsWith("/documents/691111111111111111111114") &&
					(c.body as { pinned: boolean }).pinned === true
			)
		).toBe(true);
		await page.getByRole("button", { name: "Unpin style-guide.md" }).click();
		await vi.waitFor(() => expect(shown("Pinned: 100 of 100,000 characters")).toBe(true));
	});

	it("shows the server's refusal when a pin would pass the budget", async () => {
		installFetch(() =>
			Response.json(
				{ message: "Pinning this file would bring the pinned files past the 100,000 limit." },
				{ status: 413 }
			)
		);
		mount();
		await vi.waitFor(() => expect(shown("notes.txt")).toBe(true));
		await page.getByRole("button", { name: "Pin notes.txt" }).click();
		await vi.waitFor(() => expect(shown("past the 100,000 limit")).toBe(true));
		expect(document.querySelectorAll('[data-testid="project-file-pinned"]')).toHaveLength(1);
	});

	it("removes a file after the confirmation, and warns past 50,000 pinned characters", async () => {
		files = [
			file("691111111111111111111111", "big.md", { pinned: true, chars: 60_000, mine: true }),
			file("691111111111111111111112", "other.md", { mine: true }),
		];
		vi.spyOn(window, "confirm").mockReturnValue(true);
		mount();
		await vi.waitFor(() => expect(shown("big.md")).toBe(true));
		expect(shown("Replies in this project will be slower and cost more")).toBe(true);
		await page.getByRole("button", { name: "Remove other.md" }).click();
		await vi.waitFor(() => expect(shown("other.md")).toBe(false));
		expect(
			calls.some(
				(c) => c.method === "DELETE" && c.url.endsWith("/documents/691111111111111111111112")
			)
		).toBe(true);
	});

	it("follows the list while a file is still preparing", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			files = [
				file("691111111111111111111111", "slow.pdf", {
					status: "pending",
					hasText: false,
					chars: 0,
				}),
			];
			mount();
			await vi.waitFor(() => expect(shown("Preparing")).toBe(true));
			const before = calls.filter((c) => c.method === "GET" && c.url.endsWith(ROOT)).length;
			files[0] = { ...files[0], status: "ready", hasText: true, chars: 300 };
			await vi.advanceTimersByTimeAsync(3100);
			await vi.waitFor(() => expect(shown("Searchable")).toBe(true));
			expect(
				calls.filter((c) => c.method === "GET" && c.url.endsWith(ROOT)).length
			).toBeGreaterThan(before);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses a dropped folder and offers a file picker for files only", async () => {
		files = [];
		mount();
		await vi.waitFor(() => expect(shown("No files yet")).toBe(true));
		const input = document.querySelector(
			'[data-testid="project-documents-input"]'
		) as HTMLInputElement;
		expect(input.multiple).toBe(true);
		expect(input.hasAttribute("webkitdirectory")).toBe(false);
		const zone = document.querySelector('[data-testid="project-documents-drop"]') as HTMLElement;
		const event = new Event("drop", { bubbles: true, cancelable: true }) as Event & {
			dataTransfer: unknown;
		};
		event.dataTransfer = {
			items: [
				{
					kind: "file",
					webkitGetAsEntry: () => ({ isDirectory: true }),
					getAsFile: () => new File(["x"], "papers"),
				},
			],
			files: [],
		};
		zone.dispatchEvent(event);
		await vi.waitFor(() => expect(shown("Folders can't be added")).toBe(true));
		expect(calls.some((c) => c.method === "POST")).toBe(false);
	});
});
