/**
 * The project page's Project files section (ADR 0137): one list of files with
 * their state (preparing, searchable, failed with the reason), who added each,
 * Pin and Remove only where the viewer may, the quota and the pinned-text bar,
 * and polling while a file is still being read.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { page } from "vitest/browser";

import ProjectFilesSection from "./ProjectFilesSection.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import type { z } from "zod";
import type { listProjectFilesEndpoint } from "#lib/api/v3/projectContent.ts";

type FilesPage = z.input<typeof listProjectFilesEndpoint.response>;
type ProjectFile = FilesPage["items"][number];

const PROJECT = "691111111111111111111aaa";
const ROOT = `/api/v3/projects/${PROJECT}/files`;

let files: ProjectFile[] = [];
let calls: { url: string; method: string; body?: unknown }[] = [];

function file(id: string, name: string, extra: Partial<ProjectFile> = {}): ProjectFile {
	return {
		id,
		name,
		type: "text/plain",
		size: 100,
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

const pageOf = (): FilesPage => ({
	items: files,
	nextCursor: null,
	usedChars: files.reduce((sum, f) => sum + (f.pinned ? f.chars : 0), 0),
	maxPinnedChars: 100_000,
	count: files.length,
	maxFiles: 200,
	maxFileBytes: 20 * 1024 * 1024,
});

function installFetch(onPatch?: (row: ProjectFile) => Response | undefined) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
			const method = init?.method ?? "GET";
			const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });
			if (url.endsWith(`${ROOT}?limit=200`) && method === "GET") return Response.json(pageOf());
			if (url.includes("/past-chats")) return new Response("null", { status: 404 });
			const match = url.match(/\/files\/([0-9a-f]{24})(\/retry)?$/);
			const row = match && files.find((entry) => entry.id === match[1]);
			if (row && method === "PATCH") {
				const refused = onPatch?.(row);
				if (refused) return refused;
				row.pinned = body.pinned;
				return Response.json(row);
			}
			if (row && method === "DELETE") {
				files = files.filter((entry) => entry.id !== row.id);
				return new Response(null, { status: 204 });
			}
			if (row && match?.[2] && method === "POST") {
				row.status = "pending";
				row.error = null;
				return Response.json(row);
			}
			return new Response("null", { status: 404 });
		})
	);
}

const shown = (text: string) => page.getByText(text, { exact: false }).elements().length > 0;
const mount = async () => {
	document.body.innerHTML = "";
	await renderWithApp(ProjectFilesSection, { projectId: PROJECT });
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
		await mount();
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
				conversationId: "691111111111111111111bbb",
			}),
			file("691111111111111111111122", "Glossary.md", {
				origin: "assistant",
				mine: false,
				addedBy: "Carlo Colleague",
			}),
		];
		await mount();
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
		await mount();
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
		await mount();
		await vi.waitFor(() => expect(shown("notes.txt")).toBe(true));
		await page.getByRole("button", { name: "Pin notes.txt" }).click();
		await vi.waitFor(() => expect(shown("Pinned: 1,300 of 100,000 characters")).toBe(true));
		expect(
			calls.some(
				(c) =>
					c.method === "PATCH" &&
					c.url.endsWith("/files/691111111111111111111114") &&
					(c.body as { pinned: boolean }).pinned === true
			)
		).toBe(true);
		await page.getByRole("button", { name: "Unpin style-guide.md" }).click();
		await vi.waitFor(() => expect(shown("Pinned: 100 of 100,000 characters")).toBe(true));
	});

	it("shows the server's refusal when a pin would pass the budget", async () => {
		installFetch(() =>
			Response.json(
				{
					code: "limit_reached",
					detail: "Pinning this file would bring the pinned files past the 100,000 limit.",
				},
				{ status: 413 }
			)
		);
		await mount();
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
		await mount();
		await vi.waitFor(() => expect(shown("big.md")).toBe(true));
		expect(shown("Replies in this project will be slower and cost more")).toBe(true);
		await page.getByRole("button", { name: "Remove other.md" }).click();
		await vi.waitFor(() => expect(shown("other.md")).toBe(false));
		expect(
			calls.some((c) => c.method === "DELETE" && c.url.endsWith("/files/691111111111111111111112"))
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
			await mount();
			await vi.waitFor(() => expect(shown("Preparing")).toBe(true));
			const before = calls.filter((c) => c.method === "GET" && c.url.startsWith(`${ROOT}?`)).length;
			files[0] = { ...files[0], status: "ready", hasText: true, chars: 300 };
			await vi.advanceTimersByTimeAsync(3100);
			await vi.waitFor(() => expect(shown("300 characters")).toBe(true));
			expect(shown("Preparing")).toBe(false);
			expect(
				calls.filter((c) => c.method === "GET" && c.url.startsWith(`${ROOT}?`)).length
			).toBeGreaterThan(before);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses a dropped folder and offers a file picker for files only", async () => {
		files = [];
		await mount();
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

	/** The upload and the add; `upload` and `add` answer in place of the usual. */
	function installAdd({ upload, add }: { upload?: Response; add?: Response } = {}) {
		const list = globalThis.fetch;
		const purposes: string[] = [];
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/v3/uploads") && method === "POST") {
				const metadata = new Headers(init?.headers).get("upload-metadata") ?? "";
				purposes.push(atob(/purpose ([^,]+)/.exec(metadata)?.[1] ?? ""));
				return new Response(null, {
					status: 201,
					headers: { location: "/api/v3/uploads/up1" },
				});
			}
			if (url.includes("/api/v3/uploads/")) {
				calls.push({ url, method });
				return method === "PATCH" && upload ? upload : new Response(null, { status: 204 });
			}
			if (url.endsWith(ROOT) && method === "POST") {
				calls.push({ url, method, body: JSON.parse(String(init?.body)) });
				const row = file("691111111111111111111131", "data.bin", { status: "pending" });
				return add ?? Response.json({ file: row, count: 1, usedChars: 0 }, { status: 201 });
			}
			return list(url, init);
		});
		return purposes;
	}

	const pick = (name: string) => {
		const input = document.querySelector(
			'[data-testid="project-documents-input"]'
		) as HTMLInputElement;
		const data = new DataTransfer();
		data.items.add(new File(["x"], name));
		input.files = data.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
	};

	it("adds a file from an upload checked as a document", async () => {
		files = [];
		const purposes = installAdd();
		await mount();
		await vi.waitFor(() => expect(shown("No files yet")).toBe(true));
		pick("data.bin");
		await vi.waitFor(() => expect(shown("Project files (1)")).toBe(true));
		expect(purposes).toEqual(["knowledge"]);
		expect(calls.find((c) => c.url.endsWith(ROOT) && c.method === "POST")?.body).toEqual({
			uploadId: "up1",
		});
		expect(calls.some((c) => c.method === "DELETE")).toBe(false);
	});

	it("says what a project takes when the upload refuses the file", async () => {
		files = [];
		installAdd({
			upload: Response.json(
				{ code: "unsupported_file_type", detail: "Images and archives can't be added." },
				{ status: 415 }
			),
		});
		await mount();
		await vi.waitFor(() => expect(shown("No files yet")).toBe(true));
		pick("data.zip");
		await vi.waitFor(() =>
			expect(shown("data.zip: Images and archives can't be added.")).toBe(true)
		);
		expect(calls.some((c) => c.url.endsWith(ROOT) && c.method === "POST")).toBe(false);
	});

	it("shows the server's sentence for a refused add, and gives the upload up", async () => {
		files = [];
		installAdd({
			add: Response.json(
				{ code: "conflict", detail: "That file is already in this project." },
				{ status: 409 }
			),
		});
		await mount();
		await vi.waitFor(() => expect(shown("No files yet")).toBe(true));
		pick("twice.txt");
		await vi.waitFor(() => expect(shown("That file is already in this project.")).toBe(true));
		await vi.waitFor(() =>
			expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/uploads/up1"))).toBe(true)
		);
	});
});
