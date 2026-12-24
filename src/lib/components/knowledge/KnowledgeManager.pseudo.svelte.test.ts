/** Knowledge bases, in the pseudo-locale: the list, the form and one base. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

import KnowledgeManager from "./KnowledgeManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import {
	unbracketedWords,
	useEnglish,
	usePseudoLocale,
} from "#lib/components/__tests__/enXaManage.ts";
import { m } from "#lib/paraglide/messages.js";

const ID = "a".repeat(24);
const STORE = {
	id: ID,
	name: "Team handbook",
	description: "How we work",
	owned: true,
	role: "owner",
	embeddingModelId: "embed-1",
	documentCounts: { total: 2, completed: 1, inProgress: 1, failed: 0 },
	project: null,
};

function stub() {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			const page = (items: unknown[]) => Response.json({ items, nextCursor: null });
			if (url.endsWith("/knowledge-bases/status"))
				return Response.json({ ready: true, embeddingModelIds: [], maxDocumentBytes: 1_000_000 });
			if (url.includes(`/knowledge-bases/${ID}/documents?`))
				return page([
					{
						id: "d1",
						title: "policy.pdf",
						filename: "policy.pdf",
						status: "ready",
						chunkCount: 4,
						hasFile: true,
					},
					{
						id: "d2",
						title: "draft.docx",
						filename: "draft.docx",
						status: "extracting",
						chunkCount: 0,
						hasFile: false,
					},
				]);
			if (url.endsWith(`/knowledge-bases/${ID}`)) return Response.json(STORE);
			if (url.includes("/knowledge-bases?")) return page([STORE]);
			if (url.includes("/document-readers") || url.includes("/billing-accounts")) return page([]);
			throw new Error(`unexpected fetch: ${url}`);
		})
	);
}

const ALLOWED: (string | RegExp)[] = [
	"Team handbook",
	"How we work",
	"embed-1",
	"policy.pdf",
	"draft.docx",
];

afterEach(() => {
	useEnglish();
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("Knowledge bases, in the pseudo-locale", () => {
	it("renders the list from the catalogue", async () => {
		usePseudoLocale();
		stub();
		await renderWithApp(KnowledgeManager, {});
		await expect.element(page.getByText("Team handbook")).toBeVisible();
		expect(unbracketedWords(ALLOWED)).toEqual([]);
	});

	it("renders the creation form from the catalogue", async () => {
		usePseudoLocale();
		stub();
		await renderWithApp(KnowledgeManager, {});
		await expect.element(page.getByText("Team handbook")).toBeVisible();
		const create = [...document.querySelectorAll("button")].find((b) =>
			b.textContent?.includes(m["knowledge.manager.new"]({}, { locale: "en-XA" }))
		);
		create?.click();
		await expect
			.element(page.getByText(m["knowledge.manager.form.documents"]({}, { locale: "en-XA" })))
			.toBeVisible();
		expect(unbracketedWords(ALLOWED)).toEqual([]);
	});

	it("renders one base, with its documents, from the catalogue", async () => {
		usePseudoLocale();
		stub();
		await renderWithApp(KnowledgeManager, { initialId: ID });
		await expect.element(page.getByText("policy.pdf")).toBeVisible();
		expect(unbracketedWords(ALLOWED)).toEqual([]);
	});
});

describe("Knowledge base cards", () => {
	it("do not show the embedding model's id", async () => {
		useEnglish();
		stub();
		await renderWithApp(KnowledgeManager, {});
		await expect.element(page.getByText("Team handbook")).toBeVisible();
		expect(document.body.textContent).not.toContain("embed-1");
	});
});
