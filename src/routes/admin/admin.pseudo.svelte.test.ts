/**
 * The administration area in the pseudo-locale: the layout's refusal and each
 * section's page. Every word on them comes from the catalogue; what the
 * gateway, an administrator or the deployment supplied (names, addresses,
 * environment variables) is named in `allow`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

import Layout from "./+layout.svelte";
import Connectors from "./connectors/+page.svelte";
import Knowledge from "./knowledge/+page.svelte";
import Storage from "./storage/+page.svelte";
import Web from "./web/+page.svelte";
import Assistant from "./assistant/[topic]/+page.svelte";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import {
	unbracketedWords,
	useEnglish,
	usePseudoLocale,
} from "#lib/components/__tests__/enXaManage.ts";
import { ASSISTANT_TOPICS, assistantLabel } from "#lib/settings/adminMenu.ts";
import { resetAdminSettings } from "#lib/settings/adminSettings.svelte.ts";
import { m } from "#lib/paraglide/messages.js";

vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

const en = (key: keyof typeof m) =>
	(m[key] as (i: object, o: { locale: string }) => string)({}, { locale: "en-XA" });

function stub(routes: Record<string, unknown>) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			const hit = Object.entries(routes).find(([suffix]) => url.includes(suffix));
			if (!hit) throw new Error(`unexpected fetch: ${url}`);
			return Response.json(hit[1]);
		})
	);
}

afterEach(async () => {
	await unmountRendered();
	resetAdminSettings();
	useEnglish();
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("Administration, in the pseudo-locale", () => {
	it("renders the layout's refusal, and its tabs for an administrator", async () => {
		usePseudoLocale();
		const children = (() => {}) as never;
		await renderWithApp(
			Layout,
			{
				children,
				data: { signedIn: true, identity: { email: "ana@example.org", isAdmin: false } },
			} as never,
			{ page: { data: {} } }
		);
		await expect.element(page.getByText(en("admin.layout.denied.title"))).toBeVisible();
		expect(unbracketedWords(["ana@example.org"])).toEqual([]);
		document.body.innerHTML = "";

		await renderWithApp(
			Layout,
			{ children, data: { signedIn: true, identity: { email: "a@b.c", isAdmin: true } } } as never,
			{ page: { data: { consoleEnabled: true } } }
		);
		await expect.element(page.getByText(en("admin.layout.console"))).toBeVisible();
		expect(unbracketedWords()).toEqual([]);
	});

	it("renders every screen of the assistant", async () => {
		usePseudoLocale();
		stub({
			"/admin/delegation": { enabled: true, configurable: false },
			"/admin/chat-tool-approval": {
				settings: { mode: "allow", decisionModelId: null, threshold: 0.85, instructions: "" },
				frame: { top: "", bottom: "", defaultInstructions: "" },
				killSwitchOn: false,
				decisionModels: [],
				catalogue: "ok",
				limits: { instructionsMax: 2000, thresholdMin: 0.5, thresholdMax: 0.99 },
			},
			"/admin/code-mode": { enabled: true, configurable: false },
			"/admin/compaction": { percent: 80, min: 30, max: 90, configurable: false },
			"/admin/instructions": { instructions: "", visible: true, max: 4000, configurable: false },
			"/admin/transcription": {
				model: "whisper",
				source: "stored",
				stored_model: "whisper",
				env_model: null,
				available_models: ["whisper"],
			},
			"/admin/images": {
				model: "flux-2-klein-4b",
				source: "stored",
				stored_model: "flux-2-klein-4b",
				env_model: null,
				available_models: ["flux-2-klein-4b"],
				account_available: true,
				account_reason: null,
				ask_first: false,
			},
			"/admin/title-model": {
				model: null,
				unused_model: null,
				available_models: [{ id: "m1", name: "Model one", reasoning: false }],
				configurable: false,
			},
			"/admin/hidden-models": {
				configurable: false,
				models: [
					{ id: "m1", name: "Model one", reasoning: false, hidden: false, env_unlisted: false },
				],
			},
			"/admin/slides": { defaults: {}, configurable: false },
			"/admin/starters": { enabled: false, configurable: false },
			"/admin/browser": {
				enabled: false,
				max_file_mb: 100,
				sites_allow: [],
				sites_deny: [],
				limits: {
					maxFileMb: { min: 1, max: 1024 },
				},
				configurable: false,
			},
			"/admin/document-reader": {
				extractor_model: "scan-1",
				extractor_source: "stored",
				available_extractor_models: [{ id: "scan-1", local: false }],
			},
			"/admin/dictation": {
				mode: "browser",
				transcriptionModel: "whisper",
				transcriptionSource: "first-available",
				configurable: false,
			},
		});
		for (const topic of ASSISTANT_TOPICS) {
			await renderWithApp(Assistant, { data: { topic } } as never);
			await expect
				.poll(() => document.querySelector('[data-testid^="topic-body"], input, select, textarea'))
				.not.toBeNull();
			expect(document.title).toContain(assistantLabel[topic]());
			expect(
				unbracketedWords([
					"ADMIN_INSTRUCTIONS",
					"CHAT_DELEGATION",
					"CHAT_DICTATION",
					"CHAT_BROWSER_ENABLED",
					"CHAT_TRANSCRIPTION_MODEL",
					"CHAT_IMAGE_MODEL",
					"generate_image",
					"flux-2-klein-4b",
					"Model one",
					"whisper",
					"research",
					"delegate",
					"scan-1",
				]),
				topic
			).toEqual([]);
			await unmountRendered();
			document.body.innerHTML = "";
		}
	});

	it("renders Web: web search and fetching", async () => {
		usePseudoLocale();
		stub({
			"/admin/web-search": { state: "on", backend: "jina" },
			"/admin/fetching": {
				renderer: { configured: true, reachable: false, reason: "refused" },
				retiredSetting: true,
			},
		});
		await renderWithApp(Web, {});
		await expect
			.element(
				page.getByText(
					m["admin.web_search.group.backend"]({ backend: "jina" }, { locale: "en-XA" })
				)
			)
			.toBeVisible();
		await expect.element(page.getByText(en("admin.fetch.browser"))).toBeVisible();
		expect(
			unbracketedWords(["FETCH_BACKEND", "PLAYWRIGHT_WS_ENDPOINT", "refused", "jina"])
		).toEqual([]);
	});

	it("renders Storage", async () => {
		usePseudoLocale();
		stub({
			"/admin/storage": {
				retentionDays: 30,
				defaultDays: 90,
				maxDays: 3650,
				configurable: false,
				files: 3,
				bytes: 4096,
				expiring: { files: 0, bytes: 0 },
			},
		});
		await renderWithApp(Storage, {});
		await expect.element(page.getByText(en("admin.storage.keep_for"))).toBeVisible();
		expect(unbracketedWords(["CHAT_FILE_RETENTION_DAYS"])).toEqual([]);
	});

	it("renders Knowledge", async () => {
		usePseudoLocale();
		stub({
			"/admin/knowledge": {
				enabled: true,
				ready: true,
				embedding_model: "embed-1",
				extractor_model: "ocr-1",
				extractor_source: "env",
				vector_store: "pg",
				chunk_chars: 1200,
				chunk_overlap: 150,
				max_upload_bytes: 1000,
				source: "console",
				propagation_seconds: 30,
				detail: null,
				available_embedding_models: ["embed-1"],
				available_extractor_models: [{ id: "ocr-1", local: false }],
				bases: [
					{
						id: "b1",
						name: "Team handbook",
						description: "How we work",
						owner_email: "ana@example.org",
						group_name: null,
						embedding_model: "embed-0",
						dimensions: 3,
						document_count: 2,
						chunk_count: 9,
						failed_count: 1,
						stale: true,
						share_count: 0,
						created_at: "2026-01-01T00:00:00Z",
					},
				],
				stale_base_count: 1,
				history: [
					{
						id: "h1",
						embedding_model: "embed-1",
						extractor_model: null,
						chunk_chars: null,
						chunk_overlap: null,
						reason: "",
						changed_by: "ana@example.org",
						created_at: "2026-01-01T00:00:00Z",
					},
				],
			},
		});
		await renderWithApp(Knowledge, {});
		await expect.element(page.getByText(en("admin.knowledge.pipeline.title"))).toBeVisible();
		expect(
			unbracketedWords([
				"embed-1",
				"embed-0",
				"ocr-1",
				"Team handbook",
				"How we work",
				"ana@example.org",
				"CHAT_OCR_MODEL",
				// A date, formatted by `Intl` in the page's language.
				/^[A-Z][a-z]{2} \d{1,2}, \d{4}/,
			])
		).toEqual([]);
	});

	it("renders Connectors, with its add form", async () => {
		usePseudoLocale();
		stub({
			"/api/mcp/servers": [
				{ id: "base-wiki", name: "wiki", url: "https://wiki.test/mcp", type: "base", mode: "on" },
			],
			"/api/v2/mcp/connectors": {
				data: [
					{
						id: "c1",
						name: "Notion",
						url: "https://notion.test/mcp",
						auth: "oauth",
						scope: "deployment",
						mode: "locked",
						alwaysLoaded: true,
					},
				],
			},
		});
		await renderWithApp(Connectors, {});
		await expect.element(page.getByText("Notion", { exact: true })).toBeVisible();
		(
			[...document.querySelectorAll("button")].find((b) =>
				b.textContent?.includes(en("admin.connectors.add"))
			) as HTMLButtonElement
		).click();
		await expect.element(page.getByText(en("admin.connectors.form.auth"))).toBeVisible();
		expect(
			unbracketedWords([
				"Notion",
				"wiki",
				// A row without a description shows the address's host.
				"notion.test",
				"https://",
				"MCP_SERVERS",
				".env",
				// The example name in the form is a message that happens to be a product name.
				/^\[?Notion/,
			])
		).toEqual([]);
	});
});
