/**
 * The document reader on a knowledge base: the create form, base settings (no
 * prompt: it applies to new uploads), and "Re-read with…" per file document.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import KnowledgeManager from "./KnowledgeManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";

const ID = "b".repeat(24);

interface Setup {
	owned?: boolean;
	role?: string;
	readerModel?: string | null;
	/** The first answers to `/document-readers` that fail. */
	readerFailures?: number;
	documents?: {
		id: string;
		status: string;
		hasFile: boolean;
		title: string;
		documentReaderId?: string;
		readerFallback?: boolean;
	}[];
}

const FILE_DOC: Setup["documents"] extends (infer D)[] | undefined ? D : never = {
	id: "f1",
	status: "ready",
	hasFile: true,
	title: "report.pdf",
};
const TEXT_DOC = { id: "t1", status: "ready", hasFile: false, title: "pasted note" };

function stub({
	owned = true,
	role = "owner",
	readerModel = null,
	readerFailures = 0,
	documents,
}: Setup = {}) {
	const posts: { url: string; body: unknown }[] = [];
	const store = {
		id: ID,
		name: "Handbook",
		description: "",
		owned,
		role,
		embeddingModelId: "embed-1",
		documentReaderId: readerModel,
		documentCounts: { total: 2, completed: 2, inProgress: 0, failed: 0 },
		project: null,
	};
	const docs = (documents ?? [FILE_DOC, TEXT_DOC]).map((d) => ({
		...d,
		filename: d.title,
		chunkCount: 1,
		error: null,
	}));
	const page = (items: unknown[]) => Response.json({ items, nextCursor: null });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method !== "GET") {
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				posts.push({ url, body });
				if (method === "PATCH")
					return Response.json({ ...store, documentReaderId: body.documentReaderId || null });
				return Response.json(store);
			}
			if (url.endsWith("/knowledge-bases/status"))
				return Response.json({
					ready: true,
					embeddingModelId: "embed-1",
					embeddingModelIds: ["embed-1"],
					defaultDocumentReaderId: "markitdown",
					maxDocumentBytes: 1_000_000,
				});
			if (url.includes("/document-readers") && readerFailures-- > 0)
				return new Response("", { status: 502 });
			if (url.includes("/document-readers"))
				return page(["markitdown", "docling", "mistral-ocr"].map((id) => ({ id })));
			if (url.includes(`/knowledge-bases/${ID}/documents?`)) return page(docs);
			if (url.endsWith(`/knowledge-bases/${ID}`)) return Response.json(store);
			if (url.includes("/knowledge-bases?")) return page([store]);
			if (url.includes("/billing-accounts")) return page([]);
			throw new Error(`unexpected fetch: ${url}`);
		})
	);
	return posts;
}

const buttons = () => [...document.querySelectorAll("button")];
const byText = (text: string) => buttons().find((b) => b.textContent?.trim() === text);

async function open(setup: Setup = {}) {
	const posts = stub(setup);
	await renderWithApp(KnowledgeManager, { initialId: ID });
	await vi.waitFor(() => expect(document.body.textContent).toContain("report.pdf"));
	return posts;
}

const select = (id: string) => document.getElementById(id) as HTMLSelectElement;

function choose(el: HTMLSelectElement, value: string) {
	el.value = value;
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

describe("a base's reader", () => {
	it("shows the base's reader in settings and saves a change at once, with no confirm", async () => {
		const posts = await open({ readerModel: "docling" });
		const picker = select("kb-reader-current");
		expect(picker.value).toBe("docling");
		expect([...picker.options].map((o) => o.text)).toEqual([
			"Default (markitdown)",
			"markitdown",
			"docling",
			"mistral-ocr",
		]);
		const confirm = vi.spyOn(window, "confirm");
		choose(picker, "mistral-ocr");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		expect(posts[0]).toEqual({
			url: expect.stringContaining(`/api/v3/knowledge-bases/${ID}`),
			body: { documentReaderId: "mistral-ocr" },
		});
		expect(confirm).not.toHaveBeenCalled();
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"New uploads to this knowledge base use this reader"
			)
		);
	});

	it("asks for the readers again while polling, until they have been read", async () => {
		await open({ readerFailures: 1, documents: [{ ...FILE_DOC, status: "pending" }] });
		const offered = () => [...select("kb-reader-current").options].map((o) => o.text);
		expect(offered()).not.toContain("docling");
		await vi.waitFor(() => expect(offered()).toContain("docling"), { timeout: 8_000 });
	});

	it("says it applies to files added from now on", async () => {
		await open();
		expect(document.body.textContent).toContain("Applies to files you add from now on");
	});

	it("is read-only text for a viewer", async () => {
		await open({ owned: false, role: "viewer", readerModel: "docling" });
		expect(document.getElementById("kb-reader-current")?.tagName).toBe("P");
	});
});

describe("Re-read with…", () => {
	it("is offered on a file document, not on a text-only one", async () => {
		await open();
		const reread = buttons().filter((b) => b.textContent?.includes("Re-read with"));
		expect(reread).toHaveLength(1);
		expect(reread[0].getAttribute("aria-label")).toBe("Re-read report.pdf with another reader");
	});

	it("is offered to the owner only, not to a viewer", async () => {
		await open({ owned: false, role: "viewer" });
		expect(buttons().some((b) => b.textContent?.includes("Re-read with"))).toBe(false);
	});

	it("asks which reader, then posts the choice to the reread route", async () => {
		const posts = await open();
		byText("Re-read with…")?.click();
		await vi.waitFor(() =>
			expect(document.querySelector('[data-testid="reread-form"]')).not.toBeNull()
		);
		choose(select(`kb-reread-${FILE_DOC.id}`), "docling");
		byText("Re-read")?.click();
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		expect(posts[0]).toEqual({
			url: expect.stringContaining(`/knowledge-bases/${ID}/documents/f1/reread`),
			body: { documentReaderId: "docling" },
		});
	});

	it("shows the server's refusal on the screen", async () => {
		stub();
		const inner = fetch;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input).endsWith("/reread"))
					return Response.json(
						{
							code: "conflict",
							detail: "This document is already being prepared for search. Wait for it to finish.",
						},
						{ status: 409 }
					);
				return inner(input, init);
			})
		);
		await renderWithApp(KnowledgeManager, { initialId: ID });
		await vi.waitFor(() => expect(document.body.textContent).toContain("report.pdf"));
		byText("Re-read with…")?.click();
		await vi.waitFor(() => expect(byText("Re-read")).toBeDefined());
		byText("Re-read")?.click();
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("already being prepared for search")
		);
	});
});

describe("create form", () => {
	it("offers the reader, defaulting to the admin's, and sends the choice", async () => {
		const posts = stub();
		await renderWithApp(KnowledgeManager, {});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Handbook"));
		const newButton = buttons().find((b) => /new|create/i.test(b.textContent ?? ""));
		newButton?.click();
		await vi.waitFor(() => expect(document.getElementById("kb-reader")).not.toBeNull());
		const picker = select("kb-reader");
		expect(picker.value).toBe("");
		expect(picker.options[0].text).toBe("Default (markitdown)");
		const name = document.getElementById("kb-name") as HTMLInputElement;
		name.value = "New base";
		name.dispatchEvent(new Event("input", { bubbles: true }));
		choose(picker, "docling");
		(document.querySelector("form") as HTMLFormElement).requestSubmit();
		await vi.waitFor(() => expect(posts.length).toBeGreaterThan(0));
		expect(posts[0].body).toMatchObject({ name: "New base", documentReaderId: "docling" });
	});
});

describe("the reader a document was read with", () => {
	it("says which reader read it, and flags a fallback where the file is listed", async () => {
		await open({
			documents: [
				{ ...FILE_DOC, documentReaderId: "docling" },
				{
					id: "f2",
					status: "ready",
					hasFile: true,
					title: "other.pdf",
					documentReaderId: "markitdown",
					readerFallback: true,
				},
			],
		});
		const used = document.querySelector('[data-testid="reader-used"]');
		expect(used?.textContent).toContain("Read with docling");
		const fallback = document.querySelector('[data-testid="reader-fallback"]');
		expect(fallback?.textContent).toContain("markitdown");
		expect(fallback?.textContent).toContain("not available to you");
	});
});

describe("the list of readers", () => {
	const readerReads = () =>
		vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/document-readers")).length;
	const statusReads = () =>
		vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/knowledge-bases/status"))
			.length;

	it("is read when the screen opens, not at every poll", async () => {
		await open({
			documents: [{ id: "p1", status: "pending", hasFile: true, title: "report.pdf" }],
		});
		await vi.waitFor(() => expect(statusReads()).toBeGreaterThan(1), { timeout: 8_000 });
		expect(readerReads()).toBe(1);
	});

	it("keeps what it had when a later read fails", async () => {
		await open();
		const usual = vi.mocked(fetch).getMockImplementation() as typeof fetch;
		vi.mocked(fetch).mockImplementation(async (url, init) =>
			String(url).includes("/document-readers")
				? new Response("", { status: 502 })
				: usual(url, init)
		);
		byText("All knowledge bases")?.click();
		await vi.waitFor(() => expect(readerReads()).toBe(2));
		await vi.waitFor(() => expect(document.body.textContent).toContain("Handbook"));
		buttons()
			.find((b) => b.textContent?.includes("Handbook"))
			?.click();
		await vi.waitFor(() => expect(select("kb-reader-current")?.options).toHaveLength(4));
	});
});
