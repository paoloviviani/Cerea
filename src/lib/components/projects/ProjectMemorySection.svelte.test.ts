/**
 * The project overlay's Memory section: notes with their author and source
 * chat, add/edit/delete through the project's routes, and the marks on notes
 * past the prompt budget.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { page } from "vitest/browser";

import ProjectMemorySection from "./ProjectMemorySection.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import type { z } from "zod";
import type { listProjectNotesEndpoint } from "#lib/api/v3/projectContent.ts";

type ProjectNote = z.input<typeof listProjectNotesEndpoint.response>["items"][number];

const PROJECT = "691111111111111111111aaa";
const ROOT = `/api/v3/projects/${PROJECT}/memory`;

let notes: ProjectNote[] = [];
let calls: { url: string; method: string; body?: { text?: string } }[] = [];
let nextId = 3;

function note(id: string, text: string, extra: Partial<ProjectNote> = {}): ProjectNote {
	return {
		id,
		text,
		source: "user",
		author: "Olga Owner",
		mine: false,
		canManage: true,
		createdAt: "2026-10-01T10:00:00.000Z",
		updatedAt: "2026-10-01T10:00:00.000Z",
		...extra,
	};
}

function installFetch() {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(init.body) as { text?: string }) : undefined;
			calls.push({ url, method, body });
			if (url === ROOT || url === `${ROOT}?limit=100`) {
				if (method === "POST") {
					const created = note(`69${String(nextId++).padStart(22, "0")}`, body?.text ?? "", {
						author: "Carlo Colleague",
						mine: true,
						canManage: true,
					});
					notes.push(created);
					return Response.json(created, { status: 201 });
				}
				return Response.json({ items: notes, nextCursor: null });
			}
			const match = url.match(/\/memory\/([0-9a-f]{24})$/);
			const row = match && notes.find((entry) => entry.id === match[1]);
			if (row && method === "PATCH") {
				row.text = body?.text ?? row.text;
				return Response.json(row);
			}
			if (row && method === "DELETE") {
				notes = notes.filter((entry) => entry.id !== row.id);
				return new Response(null, { status: 204 });
			}
			return new Response("null", { status: 404 });
		})
	);
}

const shown = (text: string) => page.getByText(text, { exact: false }).elements().length > 0;

describe("ProjectMemorySection", () => {
	beforeEach(async () => {
		notes = [
			note("691111111111111111111111", "Deploys go through the release branch."),
			note("691111111111111111111112", "Staging resets on Mondays.", {
				author: "deleted user",
				source: "model",
				conversationId: "691111111111111111119999",
			}),
		];
		calls = [];
		nextId = 3;
		installFetch();
		await renderWithApp(ProjectMemorySection, { projectId: PROJECT });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("lists each note with its author, its date and the chat it came from", async () => {
		await vi.waitFor(() => expect(shown("Deploys go through the release branch.")).toBe(true));
		expect(shown("Added by Olga Owner")).toBe(true);
		// An erased author reads as "deleted user", and a model-written note links its chat.
		expect(shown("deleted user")).toBe(true);
		// The source chat is linked from the overlay, not the row (a link cannot sit in a button).
		await page.getByTestId("project-memory-row").nth(1).click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
		const link = document.querySelector('a[href$="/conversation/691111111111111111119999"]');
		expect(link).not.toBeNull();
		expect(shown("Project notes (2)")).toBe(true);
	});

	it("previews each note on two lines and opens it in full in an overlay", async () => {
		const long = "A long note about release practice. " + "word ".repeat(200);
		notes = [note("691111111111111111111111", long, { mine: true })];
		document.body.innerHTML = "";
		await renderWithApp(ProjectMemorySection, { projectId: PROJECT });
		await vi.waitFor(() => expect(shown("A long note about release practice.")).toBe(true));
		const preview = document.querySelector(
			'[data-testid="project-memory-row"] .line-clamp-2'
		) as HTMLElement;
		expect(getComputedStyle(preview).webkitLineClamp).toBe("2");
		// Clamped for real: the box is two lines tall, not the full text.
		const lineHeight = parseFloat(getComputedStyle(preview).lineHeight);
		expect(preview.getBoundingClientRect().height).toBeLessThan(lineHeight * 2.5);
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		const row = page.getByTestId("project-memory-row").first();
		await row.click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
		const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
		expect(dialog.textContent).toContain(long.trim());
		expect(dialog.textContent).toContain("Added by you");

		const rowEl = row.element() as HTMLElement;
		await page.getByRole("button", { name: "Close" }).click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
		expect(document.activeElement).toBe(rowEl);
	});

	it("closes the overlay on Escape and returns focus to the row", async () => {
		await vi.waitFor(() => expect(shown("Staging resets on Mondays.")).toBe(true));
		const rowEl = page.getByTestId("project-memory-row").first().element() as HTMLElement;
		rowEl.focus();
		rowEl.click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
		expect(document.activeElement).toBe(rowEl);
	});

	it("deletes a note from the overlay and closes it", async () => {
		await vi.waitFor(() => expect(shown("Deploys go through the release branch.")).toBe(true));
		await page.getByTestId("project-memory-row").first().click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("button", { name: "Delete" }).click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
		expect(
			calls.some(
				(call) => call.method === "DELETE" && call.url.endsWith(`${ROOT}/691111111111111111111111`)
			)
		).toBe(true);
		expect(shown("Deploys go through the release branch.")).toBe(false);
	});

	it("adds a note through the project's route and appends it as the viewer's own", async () => {
		await vi.waitFor(() => expect(shown("Staging resets on Mondays.")).toBe(true));
		await page.getByRole("button", { name: "Add note" }).first().click();
		await vi.waitFor(() => expect(document.querySelector("#project-memory-draft")).not.toBeNull());
		const box = document.querySelector("#project-memory-draft") as HTMLTextAreaElement;
		box.value = "Use the shared staging key vault.";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		await page.getByRole("button", { name: "Save" }).click();
		await vi.waitFor(() => expect(shown("Use the shared staging key vault.")).toBe(true));
		expect(shown("Added by you")).toBe(true);
		expect(
			calls.some(
				(call) =>
					call.method === "POST" &&
					call.url.endsWith(ROOT) &&
					call.body?.text === "Use the shared staging key vault."
			)
		).toBe(true);
	});

	it("offers Edit and Delete only on the notes the viewer may change", async () => {
		notes = [
			note("691111111111111111111111", "Somebody else's note.", { canManage: false }),
			note("691111111111111111111112", "My own note.", { mine: true, canManage: true }),
		];
		document.body.innerHTML = "";
		await renderWithApp(ProjectMemorySection, { projectId: PROJECT });
		await vi.waitFor(() => expect(shown("Somebody else's note.")).toBe(true));
		expect(page.getByRole("button", { name: "Edit" }).elements()).toHaveLength(1);
		expect(page.getByRole("button", { name: "Delete" }).elements()).toHaveLength(1);
	});

	it("edits and deletes a note the viewer may change", async () => {
		await vi.waitFor(() => expect(shown("Deploys go through the release branch.")).toBe(true));
		await page.getByRole("button", { name: "Edit" }).first().click();
		const box = document.querySelector('textarea[aria-label="Edit note"]') as HTMLTextAreaElement;
		box.value = "Deploys go through main.";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		await page.getByRole("button", { name: "Save" }).click();
		await vi.waitFor(() => expect(shown("Deploys go through main.")).toBe(true));
		expect(
			calls.some(
				(call) =>
					call.method === "PATCH" &&
					call.url.endsWith(`${ROOT}/691111111111111111111111`) &&
					call.body?.text === "Deploys go through main."
			)
		).toBe(true);

		// The edit happened in the overlay, which stays open on the saved note.
		await page.getByRole("button", { name: "Close" }).click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
		await page.getByRole("button", { name: "Delete" }).first().click();
		await vi.waitFor(() => expect(shown("Deploys go through main.")).toBe(false));
		expect(
			calls.some(
				(call) => call.method === "DELETE" && call.url.endsWith(`${ROOT}/691111111111111111111111`)
			)
		).toBe(true);
	});

	it("marks the notes past the prompt budget as no longer sent", async () => {
		// Six ~1,900-character notes exceed the 8,000-character block, so the
		// oldest two must be marked — with the arithmetic the server uses.
		notes = Array.from({ length: 6 }, (_, index) =>
			note(`69${String(index).padStart(22, "0")}`, `Long note ${index}. ` + "x".repeat(1900))
		);
		document.body.innerHTML = "";
		await renderWithApp(ProjectMemorySection, { projectId: PROJECT });
		await vi.waitFor(() =>
			expect(page.getByText("Not used any more", { exact: true }).elements().length).toBe(2)
		);
		expect(shown("so the assistant does not see them")).toBe(true);
	});
});
