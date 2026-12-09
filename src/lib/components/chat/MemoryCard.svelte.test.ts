/**
 * The transcript row for the assistant's writes: a project file it added or replaced shows its name,
 * a link to the project's files and, for an added one, a Remove that deletes it through the
 * project's documents route. A replaced file offers no undo: the old text is gone.
 */
import { describe, expect, it, afterEach, vi } from "vitest";
import { page } from "@vitest/browser/context";

import MemoryCard from "./MemoryCard.svelte";
import { renderWithApp } from "$lib/components/__tests__/renderWithApp";
import { MessageUpdateType, type MessageMemoryUpdate } from "$lib/types/MessageUpdate";

const PROJECT = "691111111111111111111aaa";
const DOC = "691111111111111111111bbb";

const update = (action: "file_added" | "file_replaced"): MessageMemoryUpdate => ({
	type: MessageUpdateType.Memory,
	uuid: "u1",
	action,
	text: "Decision record.md",
	documentId: DOC,
	scope: "project",
	projectId: PROJECT,
});

const shown = (text: string) => page.getByText(text, { exact: false }).elements().length > 0;

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("MemoryCard, project files", () => {
	it("shows an added file with a link to the project's files", async () => {
		renderWithApp(MemoryCard, { update: update("file_added") });
		await vi.waitFor(() => expect(shown("Added to project files")).toBe(true));
		expect(shown("Decision record.md")).toBe(true);
		expect(
			document.querySelector(`a[href$="/projects/${PROJECT}?tab=settings#project-level-2"]`)
		).not.toBeNull();
	});

	it("removes an added file through the project's documents route", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", fetchMock);
		renderWithApp(MemoryCard, { update: update("file_added") });
		await vi.waitFor(() => expect(shown("Added to project files")).toBe(true));
		await page.getByRole("button", { name: "Remove" }).click();
		await vi.waitFor(() => expect(shown("removed")).toBe(true));
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringMatching(new RegExp(`/api/v2/projects/${PROJECT}/documents/${DOC}$`)),
			{ method: "DELETE" }
		);
	});

	it("offers no remove for a replaced file", async () => {
		renderWithApp(MemoryCard, { update: update("file_replaced") });
		await vi.waitFor(() => expect(shown("Updated project file")).toBe(true));
		expect(page.getByRole("button", { name: "Remove" }).elements()).toHaveLength(0);
		expect(document.querySelector(`a[href*="/projects/${PROJECT}"]`)).not.toBeNull();
	});
});
