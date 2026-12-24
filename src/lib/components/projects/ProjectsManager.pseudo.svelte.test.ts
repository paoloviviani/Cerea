/** The projects list in the pseudo-locale: every word on it comes from the catalogue. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

import ProjectsManager from "./ProjectsManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import {
	unbracketedWords,
	useEnglish,
	usePseudoLocale,
} from "#lib/components/__tests__/enXaManage.ts";
import { m } from "#lib/paraglide/messages.js";

const project = (id: string, name: string, extra: object = {}) => ({
	id,
	name,
	description: "",
	instructions: "",
	knowledgeBaseIds: [],
	indexPastChats: false,
	hasSearchSpace: false,
	role: "owner",
	shared: false,
	conversationCount: 2,
	othersCount: 0,
	updatedAt: "2026-01-01T00:00:00.000Z",
	...extra,
});

afterEach(() => {
	useEnglish();
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("Projects list, in the pseudo-locale", () => {
	it("renders every word from the catalogue, so none is hard-coded", async () => {
		usePseudoLocale();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					nextCursor: null,
					items: [
						project("p1", "Grant application", {
							knowledgeBaseIds: ["k1"],
							indexPastChats: true,
						}),
						project("p2", "Annual report", { role: "member", conversationCount: 1 }),
					],
				})
			)
		);
		await renderWithApp(ProjectsManager, {}, { page: { data: { knowledgeEnabled: true } } });

		const title = m["projects.manager.title"]({}, { locale: "en-XA" });
		expect(title).toMatch(/^\[.+\]$/);
		await expect.element(page.getByText(title)).toBeVisible();
		await expect.element(page.getByText("Grant application")).toBeVisible();

		expect(unbracketedWords(["Grant application", "Annual report"])).toEqual([]);
	});

	it("renders the empty state in the pseudo-locale too", async () => {
		usePseudoLocale();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ items: [], nextCursor: null }))
		);
		await renderWithApp(ProjectsManager, {});
		await expect
			.element(page.getByText(m["projects.manager.empty.title"]({}, { locale: "en-XA" })))
			.toBeVisible();
		// One way to make a project, in the empty state.
		expect(document.querySelectorAll('a[href$="/projects/new"]')).toHaveLength(1);
		expect(unbracketedWords()).toEqual([]);
	});
});
