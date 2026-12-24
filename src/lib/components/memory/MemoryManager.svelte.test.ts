/**
 * The Memory tab: the person's facts with add/edit/delete, the per-user
 * opt-in switch beside the list it governs, and the budget marks showing
 * which rows are no longer sent to the model.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { page } from "vitest/browser";
import { writable } from "svelte/store";

import MemoryManager from "./MemoryManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import type { MemoryView } from "#lib/types/Memory.ts";

let memories: MemoryView[] = [];
let calls: { url: string; method: string; body?: unknown }[] = [];
let nextId = 3;

function fact(id: string, text: string, source: "user" | "model" = "user"): MemoryView {
	return {
		id,
		text,
		source,
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	};
}

function installFetch() {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
			const method = init?.method ?? "GET";
			calls.push({
				url,
				method,
				body: init?.body ? (JSON.parse(init.body) as unknown) : undefined,
			});
			if (url.includes("/api/v3/memories?") || url.endsWith("/api/v3/memories")) {
				if (method === "POST") {
					const parsed = JSON.parse(init?.body as string) as { text: string };
					const created = fact(`69${String(nextId++).padStart(22, "0")}`, parsed.text, "user");
					memories.push(created);
					return Response.json(created, { status: 201 });
				}
				// Two to a page, as a long list comes: the screen shows every page.
				const from = Number(new URL(url, "http://x").searchParams.get("cursor") ?? 0);
				const next = from + 2 < memories.length ? String(from + 2) : null;
				return Response.json({ items: memories.slice(from, from + 2), nextCursor: next });
			}
			const match = url.match(/\/api\/v3\/memories\/([0-9a-f]{24})$/);
			if (match) {
				const row = memories.find((entry) => entry.id === match[1]);
				if (!row) return new Response("null", { status: 404 });
				if (method === "PATCH") {
					const parsed = JSON.parse(init?.body as string) as { text: string };
					row.text = parsed.text;
					return Response.json(row);
				}
				if (method === "DELETE") {
					memories = memories.filter((entry) => entry.id !== row.id);
					return new Response(null, { status: 204 });
				}
			}
			return new Response("null", { status: 404 });
		})
	);
}

function settingsContext(enabled: boolean) {
	return {
		context: new Map<unknown, unknown>([["settings", writable({ memoryEnabled: enabled })]]),
	};
}

describe("MemoryManager", () => {
	beforeEach(async () => {
		memories = [fact("691111111111111111111111", "Prefers concise answers.")];
		calls = [];
		nextId = 3;
		installFetch();
		await renderWithApp(MemoryManager, {}, settingsContext(true));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("lists the stored facts with who added them", async () => {
		await vi.waitFor(() =>
			expect(page.getByText("Prefers concise answers.").elements()).not.toHaveLength(0)
		);
		expect(page.getByText("You added this").elements()).not.toHaveLength(0);
		expect(page.getByText("1 memory", { exact: false }).elements()).not.toHaveLength(0);
	});

	it("adds a fact through the API and appends it to the list", async () => {
		await vi.waitFor(() =>
			expect(page.getByText("Prefers concise answers.").elements()).not.toHaveLength(0)
		);
		await page.getByRole("button", { name: "Add memory" }).first().click();
		await vi.waitFor(() => expect(document.querySelector("#memory-draft")).not.toBeNull());
		const box = document.querySelector("#memory-draft") as HTMLTextAreaElement;
		box.value = "Speaks Italian.";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		await page.getByRole("button", { name: "Save" }).click();
		await vi.waitFor(() =>
			expect(page.getByText("Speaks Italian.").elements()).not.toHaveLength(0)
		);
		expect(
			calls.some(
				(call) =>
					call.method === "POST" &&
					call.url.endsWith("/api/v3/memories") &&
					(call.body as { text?: string } | undefined)?.text === "Speaks Italian."
			)
		).toBe(true);
	});

	it("edits a fact in place through the API", async () => {
		await vi.waitFor(() =>
			expect(page.getByText("Prefers concise answers.").elements()).not.toHaveLength(0)
		);
		await page.getByRole("button", { name: "Edit" }).click();
		const box = [...document.querySelectorAll("textarea")].find(
			(entry) => entry.value === "Prefers concise answers."
		) as HTMLTextAreaElement;
		box.value = "Prefers long answers.";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		await page.getByRole("button", { name: "Save" }).click();
		await vi.waitFor(() =>
			expect(page.getByText("Prefers long answers.").elements()).not.toHaveLength(0)
		);
		expect(
			calls.some(
				(call) =>
					call.method === "PATCH" &&
					call.url.endsWith("/api/v3/memories/691111111111111111111111") &&
					(call.body as { text?: string } | undefined)?.text === "Prefers long answers."
			)
		).toBe(true);
	});

	it("deletes a fact through the API and removes its row", async () => {
		await vi.waitFor(() =>
			expect(page.getByText("Prefers concise answers.").elements()).not.toHaveLength(0)
		);
		await page.getByRole("button", { name: "Delete" }).click();
		await vi.waitFor(() =>
			expect(page.getByText("Prefers concise answers.").elements()).toHaveLength(0)
		);
		expect(
			calls.some(
				(call) =>
					call.method === "DELETE" && call.url.endsWith("/api/v3/memories/691111111111111111111111")
			)
		).toBe(true);
	});

	it("previews each memory on two lines and opens it in full in an overlay", async () => {
		const long = "A long memory about writing style. " + "word ".repeat(60);
		memories = [fact("691111111111111111111111", long.trim())];
		calls = [];
		document.body.innerHTML = "";
		await renderWithApp(MemoryManager, {}, settingsContext(true));
		await vi.waitFor(() =>
			expect(document.querySelector('[data-testid="memory-row"]')).not.toBeNull()
		);
		const preview = document.querySelector(
			'[data-testid="memory-row"] .line-clamp-2'
		) as HTMLElement;
		expect(getComputedStyle(preview).webkitLineClamp).toBe("2");
		const lineHeight = parseFloat(getComputedStyle(preview).lineHeight);
		expect(preview.getBoundingClientRect().height).toBeLessThan(lineHeight * 2.5);
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		const row = page.getByTestId("memory-row").first();
		await row.click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
		const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
		expect(dialog.textContent).toContain(long.trim());
		expect(dialog.textContent).toContain("You added this");

		const rowEl = row.element() as HTMLElement;
		await page.getByRole("button", { name: "Close" }).click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
		expect(document.activeElement).toBe(rowEl);
	});

	it("closes the overlay on Escape and returns focus to the row", async () => {
		await vi.waitFor(() =>
			expect(document.querySelector('[data-testid="memory-row"]')).not.toBeNull()
		);
		const rowEl = page.getByTestId("memory-row").first().element() as HTMLElement;
		rowEl.focus();
		rowEl.click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
		expect(document.activeElement).toBe(rowEl);
	});

	it("links the source chat from the overlay, not the row", async () => {
		memories = [
			{
				...fact("691111111111111111111111", "Likes tea.", "model"),
				conversationId: "692222222222222222222222",
			},
		];
		document.body.innerHTML = "";
		await renderWithApp(MemoryManager, {}, settingsContext(true));
		await vi.waitFor(() =>
			expect(document.querySelector('[data-testid="memory-row"]')).not.toBeNull()
		);
		expect(document.querySelector('[data-testid="memory-row"] a')).toBeNull();
		await page.getByTestId("memory-row").first().click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
		expect(
			document.querySelector('[role="dialog"] a[href$="/conversation/692222222222222222222222"]')
		).not.toBeNull();
	});

	it("deletes a memory from the overlay and closes it", async () => {
		await vi.waitFor(() =>
			expect(document.querySelector('[data-testid="memory-row"]')).not.toBeNull()
		);
		await page.getByTestId("memory-row").first().click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
		await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
		expect(
			calls.some(
				(call) =>
					call.method === "DELETE" && call.url.endsWith("/api/v3/memories/691111111111111111111111")
			)
		).toBe(true);
		expect(page.getByText("Prefers concise answers.").elements()).toHaveLength(0);
	});

	it("shows the server's sentence when a fact cannot be added", async () => {
		await vi.waitFor(() =>
			expect(page.getByText("Prefers concise answers.").elements()).not.toHaveLength(0)
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({ code: "limit_reached", detail: "Memory is full." }, { status: 409 })
			)
		);
		await page.getByRole("button", { name: "Add memory" }).first().click();
		await vi.waitFor(() => expect(document.querySelector("#memory-draft")).not.toBeNull());
		const box = document.querySelector("#memory-draft") as HTMLTextAreaElement;
		box.value = "One more.";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		await page.getByRole("button", { name: "Save" }).click();
		await expect.element(page.getByRole("alert")).toHaveTextContent("Memory is full.");
	});

	it("shows the off notice — and that nothing is sent — when the switch is off", async () => {
		document.body.innerHTML = "";
		await renderWithApp(MemoryManager, {}, settingsContext(false));
		await vi.waitFor(() =>
			expect(page.getByText("Prefers concise answers.").elements()).not.toHaveLength(0)
		);
		// The stored facts stay visible; the switch state says they are inert.
		expect(page.getByText("Off — nothing is being remembered or used").elements()).not.toHaveLength(
			0
		);
		expect(page.getByText("Memory is off.", { exact: false }).elements()).not.toHaveLength(0);
		// The switch itself follows the setting: unchecked here…
		const box = document.querySelector('input[name="memoryEnabled"]') as HTMLInputElement;
		expect(box.checked).toBe(false);
	});

	it("reflects an enabled setting on the switch", async () => {
		await vi.waitFor(() =>
			expect(page.getByText("Prefers concise answers.").elements()).not.toHaveLength(0)
		);
		const box = document.querySelector('input[name="memoryEnabled"]') as HTMLInputElement;
		expect(box.checked).toBe(true);
	});

	it("marks the rows past the prompt budget as no longer sent", async () => {
		// Twenty ~100-character facts cannot all fit the 1500-character
		// block, so the oldest must be marked — with the same arithmetic the
		// server builds the block from.
		memories = Array.from({ length: 20 }, (_, index) =>
			fact(`69${String(index).padStart(22, "0")}`, `Memory fact number ${index}. ` + "x".repeat(80))
		);
		document.body.innerHTML = "";
		await renderWithApp(MemoryManager, {}, settingsContext(true));
		await vi.waitFor(() =>
			expect(page.getByText("Not used any more").elements()).not.toHaveLength(0)
		);
		expect(page.getByText("too old to fit", { exact: false }).elements()).not.toHaveLength(0);
	});

	describe("the fact editor", () => {
		async function openEditor() {
			await vi.waitFor(() =>
				expect(page.getByText("Prefers concise answers.").elements()).not.toHaveLength(0)
			);
			await page.getByRole("button", { name: "Edit" }).click();
			await vi.waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
			return document.querySelector("textarea") as HTMLTextAreaElement;
		}
		function key(box: HTMLTextAreaElement, init: KeyboardEventInit) {
			box.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
		}

		it("is a multi-line textarea of at least three rows that grows with its content", async () => {
			const box = await openEditor();
			expect(box.tagName).toBe("TEXTAREA");
			expect(box.rows).toBeGreaterThanOrEqual(3);
			const before = box.getBoundingClientRect().height;
			box.value = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
			box.dispatchEvent(new Event("input", { bubbles: true }));
			await vi.waitFor(() => expect(box.getBoundingClientRect().height).toBeGreaterThan(before));
		});

		it("keeps Enter as a newline and saves on Ctrl+Enter", async () => {
			const box = await openEditor();
			const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
			box.dispatchEvent(enter);
			expect(enter.defaultPrevented).toBe(false);
			expect(calls.some((call) => call.method === "PATCH")).toBe(false);
			box.value = "Prefers long answers.";
			box.dispatchEvent(new Event("input", { bubbles: true }));
			key(box, { key: "Enter", ctrlKey: true });
			await vi.waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
		});

		it("saves on Cmd+Enter", async () => {
			const box = await openEditor();
			key(box, { key: "Enter", metaKey: true });
			await vi.waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
		});

		it("cancels on Escape without saving", async () => {
			const box = await openEditor();
			key(box, { key: "Escape" });
			await vi.waitFor(() => expect(document.querySelector("textarea")).toBeNull());
			expect(calls.some((call) => call.method === "PATCH")).toBe(false);
		});
	});
});
