/**
 * The transcript row for the assistant's writes: a project file it added or replaced shows its name,
 * a link to the project's files and, for an added one, a Remove that deletes it through the
 * project's documents route. A replaced file offers no undo: the old text is gone.
 */
import { describe, expect, it, afterEach, vi } from "vitest";
import { page } from "vitest/browser";

import MemoryCard from "./MemoryCard.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { MessageUpdateType, type MessageMemoryUpdate } from "#lib/types/MessageUpdate.ts";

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
		await renderWithApp(MemoryCard, { update: update("file_added") });
		await vi.waitFor(() => expect(shown("Added to project files")).toBe(true));
		expect(shown("Decision record.md")).toBe(true);
		expect(
			document.querySelector(`a[href$="/projects/${PROJECT}?tab=settings#project-level-2"]`)
		).not.toBeNull();
	});

	it("removes an added file through the project's documents route", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", fetchMock);
		await renderWithApp(MemoryCard, { update: update("file_added") });
		await vi.waitFor(() => expect(shown("Added to project files")).toBe(true));
		await page.getByRole("button", { name: "Remove" }).click();
		await vi.waitFor(() => expect(shown("removed")).toBe(true));
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringMatching(new RegExp(`/api/v3/projects/${PROJECT}/files/${DOC}$`)),
			{ method: "DELETE" }
		);
	});

	it("offers no remove for a replaced file", async () => {
		await renderWithApp(MemoryCard, { update: update("file_replaced") });
		await vi.waitFor(() => expect(shown("Updated project file")).toBe(true));
		expect(page.getByRole("button", { name: "Remove" }).elements()).toHaveLength(0);
		expect(document.querySelector(`a[href*="/projects/${PROJECT}"]`)).not.toBeNull();
	});
});

describe("MemoryCard, knowledge base files", () => {
	const BASE = "691111111111111111111ccc";
	const inBase = (action: "file_added" | "file_replaced"): MessageMemoryUpdate => ({
		type: MessageUpdateType.Memory,
		uuid: "u2",
		action,
		text: "Heron survey.md",
		documentId: DOC,
		scope: "knowledge_base",
		knowledgeBaseId: BASE,
		knowledgeBaseName: "Field notes",
		source: "example.org",
	});

	it("names the base and the source, and links to the base's page", async () => {
		await renderWithApp(MemoryCard, { update: inBase("file_added") });
		await vi.waitFor(() => expect(shown("Added to Field notes")).toBe(true));
		expect(shown("Heron survey.md")).toBe(true);
		expect(shown("from example.org")).toBe(true);
		expect(document.querySelector(`a[href$="/knowledge/${BASE}"]`)).not.toBeNull();
	});

	it("removes an added file through the knowledge base's own route", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", fetchMock);
		await renderWithApp(MemoryCard, { update: inBase("file_added") });
		await vi.waitFor(() => expect(shown("Added to Field notes")).toBe(true));
		await page.getByRole("button", { name: "Remove" }).click();
		await vi.waitFor(() => expect(shown("removed")).toBe(true));
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringMatching(new RegExp(`/api/v3/knowledge-bases/${BASE}/documents/${DOC}$`)),
			{ method: "DELETE" }
		);
	});
});

describe("MemoryCard, undoing a write to memory", () => {
	const note = (scope?: "project"): MessageMemoryUpdate => ({
		type: MessageUpdateType.Memory,
		uuid: "u3",
		action: "forgot",
		text: "Prefers metric units.",
		...(scope ? { scope, projectId: PROJECT } : {}),
	});

	it.each([
		[undefined, "/api/v3/memories"],
		["project" as const, `/api/v3/projects/${PROJECT}/memory`],
	])("adds a forgotten fact again (%s)", async (scope, path) => {
		const fetchMock = vi.fn(async () => Response.json({ id: DOC }, { status: 201 }));
		vi.stubGlobal("fetch", fetchMock);
		await renderWithApp(MemoryCard, { update: note(scope) });
		await page.getByRole("button", { name: "Undo" }).click();
		await vi.waitFor(() => expect(shown("undone")).toBe(true));
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringMatching(new RegExp(`${path}$`)),
			expect.objectContaining({ method: "POST", body: '{"text":"Prefers metric units."}' })
		);
	});

	it("shows why it could not", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({ code: "limit_reached", detail: "Memory is full." }, { status: 409 })
			)
		);
		await renderWithApp(MemoryCard, { update: note() });
		await page.getByRole("button", { name: "Undo" }).click();
		await vi.waitFor(() => expect(shown("Memory is full.")).toBe(true));
	});
});
