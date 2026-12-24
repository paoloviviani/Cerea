/** The past-chats index status, Reindex and Retry in the project settings. */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { page } from "vitest/browser";

import ProjectPastChatsIndex from "./ProjectPastChatsIndex.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import type { z } from "zod";
import type { getPastChatsEndpoint } from "#lib/api/v3/projectContent.ts";

const ROOT = "/api/v3/projects/691111111111111111111aaa/past-chats";
let state: z.input<typeof getPastChatsEndpoint.response>;
const MODELS = {
	embeddingModelId: "bge-m3",
	embeddingModelChosen: false,
	embeddingModelIds: ["bge-m3", "e5-large"],
	defaultEmbeddingModelId: "bge-m3",
};
let calls: { url: string; method: string }[] = [];

beforeEach(() => {
	calls = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: { method?: string }) => {
			const method = init?.method ?? "GET";
			calls.push({ url, method });
			if (method === "POST") {
				state = { ...state, state: "indexed", indexed: 3, failed: 0, error: null };
			}
			return Response.json(state);
		})
	);
});
afterEach(() => vi.unstubAllGlobals());

const mount = (shared = false) =>
	renderWithApp(ProjectPastChatsIndex, { projectId: "691111111111111111111aaa", shared });

describe("ProjectPastChatsIndex", () => {
	it("shows the friendly failure, and Retry then Reindex call the owner routes", async () => {
		state = {
			state: "failed",
			indexed: 2,
			indexing: 0,
			failed: 1,
			error: "Not searchable yet: the usage allowance had run out when this was prepared.",
			canManage: true,
			...MODELS,
		};
		await mount();
		await expect.element(page.getByText("Failed (1)")).toBeVisible();
		await expect.element(page.getByText(/usage allowance had run out/)).toBeVisible();
		await page.getByRole("button", { name: "Retry" }).click();
		await expect.element(page.getByText("Searchable (3)")).toBeVisible();
		expect(calls.at(-1)).toEqual({ url: `${ROOT}/retry`, method: "POST" });
		expect(page.getByRole("button", { name: "Retry" }).elements()).toHaveLength(0);
		await page.getByRole("button", { name: "Reindex" }).click();
		expect(calls.at(-1)).toEqual({ url: ROOT, method: "POST" });
	});

	it("offers no buttons to a user who cannot manage the project", async () => {
		state = {
			state: "indexed",
			indexed: 5,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: false,
			...MODELS,
		};
		await mount();
		await expect.element(page.getByText("Searchable (5)")).toBeVisible();
		expect(page.getByRole("button").elements()).toHaveLength(0);
	});

	it("changes the embedder after an inline confirm, through the reindex route", async () => {
		state = {
			state: "indexed",
			indexed: 3,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: true,
			...MODELS,
		};
		const bodies: unknown[] = [];
		const inner = fetch;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
				if (init?.body) bodies.push(JSON.parse(init.body));
				return inner(url, init as never);
			})
		);
		await mount();
		await expect.element(page.getByText("Searchable (3)")).toBeVisible();
		await page.getByRole("combobox").selectOptions("e5-large");
		await expect
			.element(page.getByText("Changing the search model reindexes all 3 documents."))
			.toBeVisible();
		expect(bodies).toEqual([]);
		await page.getByRole("button", { name: "Change and reindex" }).click();
		await expect.poll(() => bodies).toEqual([{ embeddingModelId: "e5-large" }]);
	});

	it("shows the model as text to a member who cannot manage", async () => {
		state = {
			state: "indexed",
			indexed: 5,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: false,
			...MODELS,
		};
		await mount();
		await expect.element(page.getByText("bge-m3")).toBeVisible();
		expect(page.getByRole("combobox").elements()).toHaveLength(0);
	});

	it("says not indexed, with Reindex disabled", async () => {
		state = {
			state: "none",
			indexed: 0,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: true,
			...MODELS,
			embeddingModelId: null,
		};
		await mount();
		await expect.element(page.getByText("Not searchable yet")).toBeVisible();
		await expect.element(page.getByRole("button", { name: "Reindex" })).toBeDisabled();
	});

	it("warns in a shared project that members without the chosen model do not take part", async () => {
		state = {
			state: "indexed",
			indexed: 2,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: true,
			...MODELS,
			embeddingModelChosen: true,
			embeddingModelId: "e5-large",
		};
		await mount(true);
		await expect
			.element(page.getByText(/Members who can't use this model won't add their chats/))
			.toBeVisible();
	});

	it("shows the embedding model on the card before the first turn, and choosing one makes the index", async () => {
		state = {
			state: "none",
			indexed: 0,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: true,
			...MODELS,
			embeddingModelId: null,
		};
		const bodies: unknown[] = [];
		const inner = fetch;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
				if (init?.body) bodies.push(JSON.parse(init.body));
				return inner(url, init as never);
			})
		);
		await mount();
		const select = page.getByRole("combobox", { name: "Search model" });
		await expect.element(select).toHaveDisplayValue("Default (bge-m3)");
		await select.selectOptions("e5-large");
		// Nothing is indexed, so there is nothing to confirm: it applies at once.
		expect(page.getByTestId("embedding-confirm").elements()).toHaveLength(0);
		await expect.poll(() => bodies).toEqual([{ embeddingModelId: "e5-large" }]);
	});

	it("hides the embedding model while the past-chats box is not ticked", async () => {
		state = {
			state: "indexed",
			indexed: 3,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: true,
			...MODELS,
		};
		await renderWithApp(ProjectPastChatsIndex, {
			projectId: "691111111111111111111aaa",
			enabled: false,
		});
		await expect.element(page.getByText("Searchable (3)")).toBeVisible();
		expect(page.getByRole("combobox").elements()).toHaveLength(0);
	});

	it("offers no document reader: past chats are text and never extracted", async () => {
		state = {
			state: "indexed",
			indexed: 3,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: true,
			...MODELS,
		};
		await mount();
		await expect.element(page.getByText("Searchable (3)")).toBeVisible();
		expect(page.getByText("Read documents with").elements()).toHaveLength(0);
	});

	it("shows the server's sentence for a refused reindex", async () => {
		state = {
			state: "indexed",
			indexed: 1,
			indexing: 0,
			failed: 0,
			error: null,
			canManage: true,
			...MODELS,
		};
		const inner = fetch;
		vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) =>
			init?.method === "POST"
				? Response.json(
						{ code: "unavailable", detail: "No search model is set up yet." },
						{ status: 503 }
					)
				: inner(url, init as never)
		);
		await mount();
		await page.getByRole("button", { name: "Reindex" }).click();
		await expect.element(page.getByText("No search model is set up yet.")).toBeVisible();
	});
});
