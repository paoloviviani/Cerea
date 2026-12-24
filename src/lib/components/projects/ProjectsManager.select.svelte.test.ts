/** Selecting several projects to delete them: only the ones the person owns can be ticked. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { get } from "svelte/store";
import { projectsRevision } from "#lib/stores/projectsRevision.ts";
import ProjectsManager from "./ProjectsManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";

const project = (id: string, name: string, owned: boolean) => ({
	id,
	name,
	description: "",
	instructions: "",
	knowledgeBaseIds: [],
	indexPastChats: false,
	hasSearchSpace: false,
	role: owned ? "owner" : "member",
	shared: !owned,
	conversationCount: 1,
	othersCount: 0,
	updatedAt: "2026-01-01T00:00:00.000Z",
});

const text = () => document.body.textContent ?? "";
const byTestId = (id: string) =>
	document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement;

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("Projects list selection", () => {
	it("deletes the ticked projects after a confirmation; a shared one has no checkbox", async () => {
		const deleted: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (init?.method === "DELETE") {
					deleted.push(url);
					return Response.json({});
				}
				return Response.json({
					items: [
						project("p1", "Alpha", true),
						project("p2", "Beta", true),
						project("p3", "Gamma", false),
					],
					nextCursor: null,
				});
			})
		);
		await renderWithApp(ProjectsManager, {} as never);
		await vi.waitFor(() => expect(text()).toContain("Alpha"));
		// Only the project that is not the user's own says it was shared.
		const badged = [...document.body.querySelectorAll('a[href*="/projects/p"]')].filter((card) =>
			card.textContent?.includes("shared with you")
		);
		expect(badged.map((card) => card.getAttribute("href")?.split("/").pop())).toEqual(["p3"]);
		byTestId("projects-select").click();
		await vi.waitFor(() =>
			expect(document.body.querySelectorAll('[data-testid="projects-row-check"]')).toHaveLength(2)
		);
		(
			document.body.querySelectorAll('[data-testid="projects-row-check"]')[0] as HTMLInputElement
		).click();
		await vi.waitFor(() => expect(text()).toContain("1 selected"));
		byTestId("projects-bulk-delete").click();
		await vi.waitFor(() => expect(text()).toContain("Delete 1 project"));
		expect(deleted).toHaveLength(0);
		const confirm = [...document.body.querySelectorAll("button")]
			.filter((b) => b.textContent?.trim() === "Delete")
			.at(-1) as HTMLButtonElement;
		confirm.click();
		await vi.waitFor(() => expect(deleted).toHaveLength(1));
		expect(deleted[0]).toMatch(/\/api\/v3\/projects\/p1$/);
		await vi.waitFor(() => expect(text()).not.toContain("Alpha"));
		expect(text()).toContain("Beta");
	});

	it("reads projects again once after deleting several", async () => {
		const deleted: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "DELETE") {
				deleted.push(String(input));
				return Response.json({});
			}
			return Response.json({
				items: [project("p1", "Alpha", true), project("p2", "Beta", true)],
				nextCursor: null,
			});
		});
		await renderWithApp(ProjectsManager, {} as never);
		await vi.waitFor(() => expect(text()).toContain("Alpha"));
		byTestId("projects-select").click();
		await vi.waitFor(() =>
			expect(document.body.querySelectorAll('[data-testid="projects-row-check"]')).toHaveLength(2)
		);
		for (const box of document.body.querySelectorAll<HTMLInputElement>(
			'[data-testid="projects-row-check"]'
		)) {
			box.click();
		}
		await vi.waitFor(() => expect(text()).toContain("2 selected"));
		byTestId("projects-bulk-delete").click();
		await vi.waitFor(() => expect(text()).toContain("Delete 2 projects"));
		const revision = get(projectsRevision);
		[...document.body.querySelectorAll("button")]
			.filter((b) => b.textContent?.trim() === "Delete")
			.at(-1)
			?.click();
		await vi.waitFor(() => expect(text()).not.toContain("Alpha"));
		expect(deleted).toHaveLength(2);
		expect(get(projectsRevision)).toBe(revision + 1);
	});

	it("draws each project card as one box, with its border around the whole body", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ items: [project("p1", "Alpha", true)], nextCursor: null }))
		);
		await renderWithApp(ProjectsManager, {} as never);
		await vi.waitFor(() => expect(text()).toContain("Alpha"));
		const card = document.body.querySelector('a[href$="/projects/p1"]') as HTMLElement;
		// An inline link splits its border into fragments around the block body (the broken layout).
		expect(getComputedStyle(card).display).toBe("block");
		expect(card.getClientRects()).toHaveLength(1);
	});

	it("outlines a ticked card in the accent colour", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					items: [project("p1", "Alpha", true), project("p2", "Beta", true)],
					nextCursor: null,
				})
			)
		);
		await renderWithApp(ProjectsManager, {} as never);
		await vi.waitFor(() => expect(text()).toContain("Alpha"));
		byTestId("projects-select").click();
		await vi.waitFor(() =>
			expect(document.body.querySelectorAll('[data-testid="projects-row-check"]')).toHaveLength(2)
		);
		const cardOf = (id: string) =>
			document.body.querySelector(`a[href$="/projects/${id}"]`) as HTMLElement;
		const before = getComputedStyle(cardOf("p1")).borderTopColor;
		(
			document.body.querySelectorAll('[data-testid="projects-row-check"]')[0] as HTMLInputElement
		).click();
		await vi.waitFor(() => expect(text()).toContain("1 selected"));
		expect(getComputedStyle(cardOf("p1")).borderTopColor).not.toBe(before);
		expect(getComputedStyle(cardOf("p2")).borderTopColor).toBe(before);
	});
});
