/** Project chat memory on the Knowledge page: apart, collapsed, read-only. */
import { afterEach, describe, expect, it, vi } from "vitest";

import KnowledgeManager from "./KnowledgeManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";

const base = (id: string, name: string, extra: object = {}) => ({
	id,
	name,
	description: "",
	owned: true,
	role: "owner",
	embeddingModelId: "embed-1",
	documentCounts: { total: 2, completed: 2, inProgress: 0, failed: 0 },
	project: null,
	...extra,
});

function stub(data: object[]) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/knowledge-bases/status"))
				return Response.json({ ready: true, embeddingModelIds: [], maxDocumentBytes: 1_000_000 });
			// One to a page: the screen shows every page.
			if (url.includes("/knowledge-bases?")) {
				const from = Number(new URL(url, "http://x").searchParams.get("cursor") ?? 0);
				const nextCursor = from + 1 < data.length ? String(from + 1) : null;
				return Response.json({ items: data.slice(from, from + 1), nextCursor });
			}
			if (url.includes("/document-readers") || url.includes("/billing-accounts"))
				return Response.json({ items: [], nextCursor: null });
			throw new Error(`unexpected fetch: ${url}`);
		})
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("Knowledge page and project search indexes", () => {
	it("lists ordinary bases as bases and memory bases in their own collapsed section", async () => {
		stub([
			base("a".repeat(24), "Team handbook"),
			base("b".repeat(24), "Chats of Grants", {
				project: { id: "p1", name: "Grants" },
			}),
		]);
		await renderWithApp(KnowledgeManager, {});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team handbook"));

		// The count and the cards are the person's own bases only.
		expect(document.body.textContent).toContain("Yours and shared with you (1)");
		expect(document.body.textContent).not.toContain("Chats of Grants");

		const section = document.body.querySelector(
			'[data-testid="memory-bases"]'
		) as HTMLDetailsElement;
		expect(section).not.toBeNull();
		expect(section.open).toBe(false);
		expect(section.textContent).toContain("Project search indexes (1)");
		// Labelled with the project, linking to it, and nothing to change here.
		const link = section.querySelector("a") as HTMLAnchorElement;
		expect(link.getAttribute("href")).toContain("/projects/p1");
		expect(section.textContent).toContain("Grants");
		expect(section.querySelectorAll("button")).toHaveLength(0);
	});

	it("shows no section when there is no memory base", async () => {
		stub([base("a".repeat(24), "Team handbook")]);
		await renderWithApp(KnowledgeManager, {});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team handbook"));
		expect(document.body.querySelector('[data-testid="memory-bases"]')).toBeNull();
	});
});
