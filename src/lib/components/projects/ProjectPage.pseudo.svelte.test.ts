/**
 * The project page in the pseudo-locale, on each of its three faces (new, the
 * conversations tab, the settings tab with its documents and notes sections):
 * every word on it comes from the catalogue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { writable } from "svelte/store";

import ProjectPage from "./ProjectPage.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import {
	unbracketedWords,
	useEnglish,
	usePseudoLocale,
} from "#lib/components/__tests__/enXaManage.ts";
import { connectors, connectorsLoaded } from "#lib/stores/mcpConnectors.ts";
import { m } from "#lib/paraglide/messages.js";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

const PROJECT = {
	id: "proj-1",
	name: "Grant application",
	description: "",
	instructions: "",
	knowledgeBaseIds: ["a".repeat(24)],
	indexPastChats: true,
	hasSearchSpace: false,
	retrievalLimit: 6,
	role: "owner",
	shared: true,
	members: [{ kind: "user", principal: "ana@example.org" }],
	conversationCount: 1,
	othersCount: 0,
	updatedAt: "2026-01-01T00:00:00.000Z",
};

function stubApi() {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/v3/connectors")) return Response.json({ items: [], nextCursor: null });
			if (url.endsWith("/past-chats"))
				return Response.json({
					state: "indexed",
					indexed: 4,
					indexing: 0,
					failed: 0,
					error: null,
					canManage: true,
					embeddingModelId: "bge-m3",
					embeddingModelChosen: false,
					embeddingModelIds: ["bge-m3", "e5-large"],
					defaultEmbeddingModelId: "bge-m3",
				});
			if (url.includes("/api/v3/knowledge-bases"))
				return Response.json({
					nextCursor: null,
					items: [
						{
							id: "a".repeat(24),
							name: "Call texts",
							documentCounts: { completed: 3 },
							owned: true,
						},
						{
							id: "b".repeat(24),
							name: "Past proposals",
							documentCounts: { completed: 9 },
							owned: false,
						},
					],
				});
			if (url.includes("/api/v3/billing-accounts"))
				return Response.json({ items: [], nextCursor: null });
			if (/\/files\?limit=200$/.test(url))
				return Response.json({
					items: [{ id: "d1", name: "call.pdf", status: "ready", chars: 1200, addedBy: "x" }],
					nextCursor: null,
					usedChars: 1200,
					maxFiles: 200,
					maxFileBytes: 20 * 1024 * 1024,
				});
			if (/\/memory\?limit=100$/.test(url))
				return Response.json({
					items: [
						{
							id: "n1",
							text: "Staging resets on Monday",
							source: "user",
							author: "x",
							createdAt: "2026-01-01T00:00:00.000Z",
						},
					],
					nextCursor: null,
				});
			if (/\/conversations\?limit=200$/.test(url))
				return Response.json({
					items: [
						{ id: "c1", title: "Budget questions", model: "m", updatedAt: "2026-01-01T00:00:00Z" },
					],
					nextCursor: null,
					othersCount: 0,
				});
			if (/\/api\/v3\/projects\/[^/]+$/.test(url)) return Response.json(PROJECT);
			throw new Error(`unexpected fetch: ${url}`);
		})
	);
}

const settings = () => {
	const store = writable({ activeModel: "m", webSearchEnabled: false });
	return new Map<unknown, unknown>([
		["settings", { subscribe: store.subscribe, update: store.update }],
	]);
};

const ALLOWED: (string | RegExp)[] = [
	"Grant application",
	"Call texts",
	"Past proposals",
	"call.pdf",
	"Staging resets on Monday",
	"Budget questions",
	"ana@example.org",
	// Embedding model names are catalogue data, not messages.
	"e5-large",
	// A date, formatted by `Intl` in the page's language rather than spelled by a message.
	/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/,
];

beforeEach(() => {
	connectors.set([]);
	connectorsLoaded.set(false);
	usePseudoLocale();
	stubApi();
});

afterEach(() => {
	useEnglish();
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("Project page, in the pseudo-locale", () => {
	it("renders a new project's form from the catalogue", async () => {
		await renderWithApp(ProjectPage, {} as never, {
			page: { data: { models: [{ id: "m" }] } },
			context: settings(),
		});
		const heading = m["projects.page.defaults.web_search"]({}, { locale: "en-XA" });
		await expect.element(page.getByText(heading)).toBeVisible();
		expect(unbracketedWords(ALLOWED)).toEqual([]);
	});

	it("renders the conversations tab from the catalogue", async () => {
		await renderWithApp(ProjectPage, { id: "proj-1" } as never, {
			page: { url: "/projects/proj-1", data: { models: [{ id: "m", displayName: "Model" }] } },
			context: settings(),
		});
		await expect.element(page.getByText("Budget questions")).toBeVisible();
		expect(unbracketedWords([...ALLOWED, "Model"])).toEqual([]);
	});

	it("renders the settings tab, with its files, notes, bases and sharing, from the catalogue", async () => {
		await renderWithApp(ProjectPage, { id: "proj-1" } as never, {
			page: {
				url: "/projects/proj-1?tab=settings",
				data: { models: [{ id: "m" }] },
			},
			context: settings(),
		});
		await expect.element(page.getByText("call.pdf")).toBeVisible();
		await expect.element(page.getByText("Staging resets on Monday")).toBeVisible();
		await expect.element(page.getByText("ana@example.org")).toBeVisible();
		expect(unbracketedWords(ALLOWED)).toEqual([]);
	});
});
