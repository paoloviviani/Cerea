import DeliverablesPanel from "./DeliverablesPanel.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { exportConversation } from "#lib/stores/exportConversation.ts";
import type { ArtifactRegistry } from "#lib/utils/artifacts.ts";
import type { PaneItem } from "#lib/utils/paneItems.ts";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// The panel fetches its list itself; stub the network per test. Every other
// fetch on this surface (none, currently) would hit the same stub, so each
// test sets exactly the response its path needs.
const listResponse = (files: unknown[]) =>
	vi.fn(async () => new Response(JSON.stringify({ files }), { status: 200 }));

const mountOpen = (
	props?: { items?: PaneItem[]; registry?: ArtifactRegistry },
	data: Record<string, unknown> = {}
) => {
	sidePane.openLibrary();
	return renderWithApp(DeliverablesPanel, props, {
		page: { route: { id: "/conversation/[id]" }, params: { id: "conv123456" }, data },
	});
};

const registryWith = (identifier: string, type: "markdown" | "code", title: string) =>
	({
		artifacts: new Map([
			[
				identifier,
				{
					identifier,
					versions: [
						{
							identifier,
							type,
							title,
							language: "python",
							content: "# hello",
							complete: true,
							op: "create",
							version: 1,
							messageId: "msg1",
						},
					],
				},
			],
		]),
		byMessageOp: new Map(),
	}) as ArtifactRegistry;

beforeEach(() => {
	sidePane.reset();
	exportConversation.reset();
});

afterEach(() => {
	vi.unstubAllGlobals();
	sidePane.reset();
	exportConversation.reset();
});

describe("DeliverablesPanel", () => {
	it("shows a legible empty state when the chat generated nothing", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const screen = await mountOpen();
		await expect.element(screen.getByRole("heading", { name: "In this chat" })).toBeVisible();
		await expect.element(screen.getByText("No files yet")).toBeVisible();
		screen.unmount();
	});

	it("says how long files are kept from the deployment's setting, and nothing when they never expire", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const week = await mountOpen(undefined, { fileRetentionDays: 7 });
		await expect.element(week.getByText(/Files are kept for 7 days\./)).toBeVisible();
		week.unmount();

		vi.stubGlobal("fetch", listResponse([]));
		const forever = await mountOpen(undefined, { fileRetentionDays: 0 });
		await expect.element(forever.getByText("No files yet")).toBeVisible();
		expect(forever.getByText(/kept for/).elements()).toHaveLength(0);
		expect(forever.getByText(/90 days/).elements()).toHaveLength(0);
		forever.unmount();
	});

	it("lists persisted files with kind, size, date and download/open", async () => {
		vi.stubGlobal(
			"fetch",
			listResponse([
				{
					name: "report.csv",
					mime: "text/csv",
					size: 2916,
					sha256: "aaa",
					createdAt: "2026-09-10T12:00:00.000Z",
				},
				{
					name: "chart.png",
					mime: "image/png",
					size: 2048,
					sha256: "bbb",
					createdAt: "2026-09-11T12:00:00.000Z",
				},
			])
		);
		const screen = await mountOpen();
		await expect.element(screen.getByText("report.csv")).toBeVisible();
		// Kind, size and date share one meta line per row.
		await expect.element(screen.getByText("Spreadsheet · 2.8 KB ·")).toBeVisible();
		await expect.element(screen.getByText("Image · 2.0 KB ·")).toBeVisible();
		const download = screen.getByRole("link", { name: "Download report.csv" });
		await expect.element(download).toBeVisible();
		expect(download.element().getAttribute("href")).toBe(
			"/conversation/conv123456/code-execution/output/aaa"
		);
		await expect.element(screen.getByRole("link", { name: "Open chart.png" })).toBeVisible();
		screen.unmount();
	});

	it("shows the version that was restored, not the newest one saved", async () => {
		// v2, v3, then v2 restored: the server answers by the moment each last became current.
		vi.stubGlobal(
			"fetch",
			listResponse([
				{
					name: "form.pdf",
					mime: "application/pdf",
					size: 100,
					sha256: "v3sha",
					createdAt: "2026-09-10T12:10:00.000Z",
				},
				{
					name: "form.pdf",
					mime: "application/pdf",
					size: 100,
					sha256: "v2sha",
					createdAt: "2026-09-10T12:00:00.000Z",
					latestAt: "2026-09-10T12:20:00.000Z",
				},
			])
		);
		const screen = await mountOpen();
		const download = screen.getByRole("link", { name: "Download form.pdf" });
		await expect.element(download).toBeVisible();
		expect(download.element().getAttribute("href")).toBe(
			"/conversation/conv123456/code-execution/output/v2sha"
		);
		screen.unmount();
	});

	it("carries the chat export in the pane, running the same action", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const run = vi.fn();
		exportConversation.set({ canExport: true, loading: false, run });
		const screen = await mountOpen();
		const button = screen.getByRole("button", { name: "Save this chat as Markdown" });
		await expect.element(button).toBeVisible();
		// A direct click: the scroll controller's re-measuring never lets
		// Playwright's actionability checks settle on chat surfaces.
		(button.element() as HTMLButtonElement).click();
		await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
		expect(run).toHaveBeenCalledWith({ format: "markdown", includeToolCalls: true });
		screen.unmount();
	});

	it("offers JSON and a switch for tool calls in the save action", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const run = vi.fn();
		exportConversation.set({ canExport: true, loading: false, run });
		const screen = await mountOpen();
		(screen.getByRole("radio", { name: "JSON" }).element() as HTMLInputElement).click();
		(
			screen
				.getByRole("checkbox", { name: "Include tool calls and results" })
				.element() as HTMLInputElement
		).click();
		const button = screen.getByRole("button", { name: "Save this chat as JSON" });
		await expect.element(button).toBeVisible();
		(button.element() as HTMLButtonElement).click();
		await vi.waitFor(() =>
			expect(run).toHaveBeenCalledWith({ format: "json", includeToolCalls: false })
		);
		screen.unmount();
	});

	it("stays shut until the menu button opens it", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const screen = await renderWithApp(DeliverablesPanel, undefined, {
			page: { route: { id: "/conversation/[id]" }, params: { id: "conv123456" }, data: {} },
		});
		expect(screen.baseElement.textContent).not.toContain("Artifacts");
		screen.unmount();
	});

	it("lists pane artifacts with their latest title and kind", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const screen = await mountOpen({
			items: [{ kind: "artifact", identifier: "plan-1", label: "Trip plan" }],
			registry: registryWith("plan-1", "markdown", "Trip plan"),
		});
		await expect.element(screen.getByText("Trip plan")).toBeVisible();
		await expect.element(screen.getByText("Document")).toBeVisible();
		// The header count covers pane items, not just stored files.
		await expect.element(screen.getByText("1")).toBeVisible();
		screen.unmount();
	});

	it("opens the existing artifact view when its row is clicked", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const open = vi.spyOn(sidePane, "openArtifact");
		const screen = await mountOpen({
			items: [{ kind: "artifact", identifier: "plan-1", label: "Trip plan" }],
			registry: registryWith("plan-1", "markdown", "Trip plan"),
		});
		const button = screen.getByRole("button", { name: "Open Trip plan in panel" });
		await expect.element(button).toBeVisible();
		// A direct click: the scroll controller's re-measuring never lets
		// Playwright's actionability checks settle on chat surfaces.
		(button.element() as HTMLButtonElement).click();
		await vi.waitFor(() => expect(open).toHaveBeenCalledWith("plan-1", null));
		open.mockRestore();
		screen.unmount();
	});

	it("keeps file rows with Download links in conversation order", async () => {
		vi.stubGlobal(
			"fetch",
			listResponse([
				{
					name: "report.csv",
					mime: "text/csv",
					size: 2916,
					sha256: "aaa",
					createdAt: "2026-09-10T12:00:00.000Z",
				},
			])
		);
		const screen = await mountOpen({
			items: [
				{ kind: "artifact", identifier: "plan-1", label: "Trip plan" },
				{ kind: "file", name: "report.csv", label: "report.csv" },
			],
			registry: registryWith("plan-1", "markdown", "Trip plan"),
		});
		await expect.element(screen.getByText("Trip plan")).toBeVisible();
		await expect.element(screen.getByText("report.csv")).toBeVisible();
		await expect.element(screen.getByText("Spreadsheet · 2.8 KB ·")).toBeVisible();
		const download = screen.getByRole("link", { name: "Download report.csv" });
		expect(download.element().getAttribute("href")).toBe(
			"/conversation/conv123456/code-execution/output/aaa"
		);
		// Conversation order, not files-first: the artifact row comes first.
		const rows = [...screen.baseElement.querySelectorAll("ul li")];
		expect(rows.map((row) => row.textContent)).toHaveLength(2);
		expect(rows[0].textContent).toContain("Trip plan");
		expect(rows[1].textContent).toContain("report.csv");
		screen.unmount();
	});

	it("opens the file-artifact view for a pane file with no stored row yet", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const open = vi.spyOn(sidePane, "openArtifact");
		const screen = await mountOpen({
			items: [{ kind: "file", name: "fresh.csv", label: "fresh.csv" }],
		});
		await expect.element(screen.getByText("fresh.csv")).toBeVisible();
		// No store metadata, so no Download link — only the panel open.
		expect(screen.baseElement.querySelector('a[aria-label="Download fresh.csv"]')).toBeNull();
		const button = screen.getByRole("button", { name: "Open fresh.csv in panel" });
		(button.element() as HTMLButtonElement).click();
		await vi.waitFor(() => expect(open).toHaveBeenCalledWith("fresh.csv", null));
		open.mockRestore();
		screen.unmount();
	});

	it("opens dashboards from their trackio rows", async () => {
		vi.stubGlobal("fetch", listResponse([]));
		const open = vi.spyOn(sidePane, "openTrackio");
		const screen = await mountOpen({
			items: [{ kind: "trackio", url: "https://trackio.example/run", label: "Training run" }],
		});
		await expect.element(screen.getByText("Training run")).toBeVisible();
		await expect.element(screen.getByText("Dashboard")).toBeVisible();
		const button = screen.getByRole("button", { name: "Open Training run in panel" });
		(button.element() as HTMLButtonElement).click();
		await vi.waitFor(() =>
			expect(open).toHaveBeenCalledWith("https://trackio.example/run", "Training run")
		);
		open.mockRestore();
		screen.unmount();
	});
});
