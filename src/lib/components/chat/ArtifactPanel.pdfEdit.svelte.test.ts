import ArtifactPanel from "./ArtifactPanel.svelte";
import { renderWithApp, unmountRendered } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { page as browserPage, userEvent } from "vitest/browser";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { cacheFileBytes, clearFileByteCache } from "#lib/utils/execution/fileIdentity.ts";
import { minimalPdf } from "#lib/utils/minimalPdf.ts";
import type { FileArtifactRegistry } from "#lib/utils/fileArtifacts.ts";

/** What `pdfReadOnlyReason` says of a file; a test sets it for one that may not be edited. */
const readOnly = vi.hoisted(() => ({ pages: 0 }));
vi.mock("#lib/utils/pdfSave.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("#lib/utils/pdfSave.ts")>();
	return {
		...real,
		pdfReadOnlyReason: async (...args: Parameters<typeof real.pdfReadOnlyReason>) =>
			args[0].numPages === readOnly.pages ? "signed" : real.pdfReadOnlyReason(...args),
	};
});

const first = minimalPdf(1, { field: "Ada" });
const second = minimalPdf(2);

function registryOf(...files: Uint8Array[]): FileArtifactRegistry {
	const versions = files.map((bytes, i) => {
		const sha256 = `${i + 1}`.repeat(64);
		cacheFileBytes(sha256, bytes);
		return { name: "report.pdf", size: bytes.length, sha256, version: i + 1, messageId: "m1" };
	});
	return { artifacts: new Map([["report.pdf", { name: "report.pdf", versions }]]) };
}

beforeEach(async () => {
	sidePane.reset();
	await browserPage.viewport(1280, 800);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await unmountRendered();
	sidePane.reset();
	clearFileByteCache();
	readOnly.pages = 0;
});

const q = <T extends Element = HTMLElement>(selector: string) =>
	document.querySelector(selector) as T | null;

describe("ArtifactPanel — a PDF with unsaved changes", () => {
	it("stays when a newer version arrives, and says so", { timeout: 90_000 }, async () => {
		const screen = await renderWithApp(
			ArtifactPanel,
			{
				registry: { artifacts: new Map(), byMessageOp: new Map() },
				fileRegistry: registryOf(first),
				items: [],
				canPersistFiles: true,
			},
			{
				page: {
					route: { id: "/conversation/[id]" },
					params: { id: "conv123456" },
					data: {},
				},
			}
		);
		screen.container.style.height = "600px";
		screen.container.style.display = "flex";
		sidePane.openArtifact("report.pdf");
		await expect.poll(() => q('[data-testid="pdf-edit"]'), { timeout: 30_000 }).not.toBeNull();
		await userEvent.click(q('[data-testid="pdf-edit"]') as Element);
		await expect.poll(() => q(".annotationLayer input"), { timeout: 30_000 }).not.toBeNull();
		await userEvent.fill(q<HTMLInputElement>(".annotationLayer input") as Element, "Grace");
		await expect.poll(() => q('[data-testid="pdf-unsaved"]')).not.toBeNull();

		await screen.rerender({ fileRegistry: registryOf(first, second) });

		await expect.poll(() => q('[data-testid="pdf-newer"]')).not.toBeNull();
		// The edited page is still there, not the new version's two.
		expect(q('[data-testid="pdf-page-total"]')?.textContent).toBe("/ 1");
		expect(q<HTMLInputElement>(".annotationLayer input")?.value).toBe("Grace");
	});

	it(
		"keeps the document while editing with nothing changed, until editing stops",
		{ timeout: 90_000 },
		async () => {
			const screen = await renderWithApp(
				ArtifactPanel,
				{
					registry: { artifacts: new Map(), byMessageOp: new Map() },
					fileRegistry: registryOf(first),
					items: [],
					canPersistFiles: true,
				},
				{
					page: {
						route: { id: "/conversation/[id]" },
						params: { id: "conv123456" },
						data: {},
					},
				}
			);
			screen.container.style.height = "600px";
			screen.container.style.display = "flex";
			sidePane.openArtifact("report.pdf");
			await expect.poll(() => q('[data-testid="pdf-edit"]'), { timeout: 30_000 }).not.toBeNull();
			await userEvent.click(q('[data-testid="pdf-edit"]') as Element);
			await expect.poll(() => q(".annotationLayer input"), { timeout: 30_000 }).not.toBeNull();

			await screen.rerender({ fileRegistry: registryOf(first, second) });

			await expect.poll(() => q('[data-testid="pdf-newer"]')).not.toBeNull();
			expect(q('[data-testid="pdf-page-total"]')?.textContent).toBe("/ 1");
			expect(q('[data-testid="pdf-edit-bar"]')).not.toBeNull();

			const stop = Array.from(document.querySelectorAll("button")).find(
				(b) => b.textContent?.trim() === "Stop editing"
			);
			await userEvent.click(stop as Element);
			await expect
				.poll(() => q('[data-testid="pdf-page-total"]')?.textContent, { timeout: 30_000 })
				.toBe("/ 2");
		}
	);
});

const slow = { timeout: 30_000 };
const pages = () => q('[data-testid="pdf-page-total"]')?.textContent;
const field = () => q<HTMLInputElement>(".annotationLayer input");
const downloadHref = () => q('[data-testid="download-original"]')?.getAttribute("href") ?? "";
const headerText = () => document.querySelector("header")?.textContent ?? "";

/** The panel on version 1 of report.pdf, being edited. */
async function editing(data: Record<string, unknown> = {}) {
	const screen = await renderWithApp(
		ArtifactPanel,
		{
			registry: { artifacts: new Map(), byMessageOp: new Map() },
			fileRegistry: registryOf(first),
			items: [],
			canPersistFiles: true,
		},
		{
			page: { route: { id: "/conversation/[id]" }, params: { id: "conv123456" }, data },
		}
	);
	screen.container.style.height = "600px";
	screen.container.style.display = "flex";
	sidePane.openArtifact("report.pdf");
	await expect.poll(() => q('[data-testid="pdf-edit"]'), slow).not.toBeNull();
	await userEvent.click(q('[data-testid="pdf-edit"]') as Element);
	await expect.poll(field, slow).not.toBeNull();
	return screen;
}

/** Version 2 arrives while version 1 is being edited, and is held back. */
async function newerArrives(screen: Awaited<ReturnType<typeof editing>>) {
	await screen.rerender({ fileRegistry: registryOf(first, second) });
	await expect.poll(() => q('[data-testid="pdf-newer"]')).not.toBeNull();
	expect(pages()).toBe("/ 1");
}

async function type(value: string) {
	await userEvent.fill(field() as Element, value);
	await expect.poll(() => q('[data-testid="pdf-unsaved"]'), slow).not.toBeNull();
}

describe(
	"ArtifactPanel — what may take a PDF being edited off the pane",
	{ timeout: 90_000 },
	() => {
		it("is never Back or a changed pin without the question, with unsaved changes", async () => {
			const screen = await editing();
			await newerArrives(screen);
			// The version on screen, asked for by its number: editing goes on.
			sidePane.openArtifact("report.pdf", 1);
			await type("Grace");

			const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
			await expect.poll(() => sidePane.viewBack).not.toBeNull();
			sidePane.viewBack?.();
			expect(ask).toHaveBeenCalledTimes(1);
			expect(sidePane.version).toBe(1);
			// Even a write that asks nothing leaves the unsaved changes where they are.
			sidePane.version = null;
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(pages()).toBe("/ 1");
			expect(field()?.value).toBe("Grace");

			sidePane.version = 1;
			ask.mockReturnValue(true);
			await expect.poll(() => sidePane.viewBack).not.toBeNull();
			sidePane.viewBack?.();
			expect(ask).toHaveBeenCalledTimes(2);
			await expect.poll(pages, slow).toBe("/ 2");
		});

		it("drops the changes for good when told to, also where the same file stays", async () => {
			await editing();
			await type("Grace");
			const ask = vi.spyOn(window, "confirm").mockReturnValue(true);
			sidePane.openArtifact("report.pdf", 1);
			expect(ask).toHaveBeenCalledTimes(1);
			await expect.poll(() => q('[data-testid="pdf-edit"]'), slow).not.toBeNull();
			await expect.poll(() => field()?.value, slow).not.toBe("Grace");
			expect(q('[data-testid="pdf-unsaved"]')).toBeNull();
		});

		it("is the user opening the newest, and the labels speak of the one on screen", async () => {
			const screen = await editing();
			await newerArrives(screen);
			expect(headerText()).toContain("v1");
			expect(headerText()).not.toContain("v2");
			expect(downloadHref()).toContain("1".repeat(64));

			sidePane.openArtifact("report.pdf", null);

			await expect.poll(pages, slow).toBe("/ 2");
			expect(headerText()).toContain("v2");
			expect(downloadHref()).toContain("2".repeat(64));
		});

		it("says it again for a later version, and keeps the focus on the page", async () => {
			const screen = await editing();
			await newerArrives(screen);
			const newer = () => q('[data-testid="pdf-newer"]');
			await userEvent.click(newer()?.querySelector("button") as Element);
			await expect.poll(newer).toBeNull();
			expect(document.activeElement).toBe(q('[data-testid="pdf-scroll"]'));
			await screen.rerender({ fileRegistry: registryOf(first, second, minimalPdf(3)) });
			await expect.poll(newer).not.toBeNull();
			expect(pages()).toBe("/ 1");
		});

		it("asks before the user's opening of the newest drops unsaved changes", async () => {
			const screen = await editing();
			await type("Grace");
			await newerArrives(screen);
			const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
			sidePane.openArtifact("report.pdf", null);
			expect(ask).toHaveBeenCalledTimes(1);
			expect(field()?.value).toBe("Grace");
			ask.mockReturnValue(true);
			sidePane.openArtifact("report.pdf", null);
			await expect.poll(pages, slow).toBe("/ 2");
		});

		it("is nothing that opens by itself, changed or not", async () => {
			await editing();
			sidePane.maybeAutoOpen("notes", 1);
			sidePane.maybeAutoOpenTrackio("https://example.test/board", "Board");
			expect(sidePane.view).toBe("artifact");
			expect(sidePane.identifier).toBe("report.pdf");
			// What the user opens does, and with nothing changed there is no question.
			const ask = vi.spyOn(window, "confirm");
			sidePane.openArtifact("notes");
			expect(sidePane.identifier).toBe("notes");
			expect(ask).not.toHaveBeenCalled();
		});

		it("is the Next version button, also where the pane already follows the newest", async () => {
			const screen = await editing();
			await newerArrives(screen);
			expect(sidePane.version).toBeNull();
			await userEvent.click(q('footer button[title="Next version"]') as Element);
			await expect.poll(pages, slow).toBe("/ 2");
		});

		it("is not a gap in the file registry, which keeps the pane", async () => {
			const screen = await editing();
			await type("Grace");
			await screen.rerender({ fileRegistry: { artifacts: new Map() } });
			await new Promise((resolve) => setTimeout(resolve, 700));
			expect(sidePane.open).toBe(true);
			expect(field()?.value).toBe("Grace");
			await screen.rerender({ fileRegistry: registryOf(first) });
			expect(field()?.value).toBe("Grace");
		});

		it("shares the version on screen, not the newer one held back", async () => {
			const posts: Record<string, unknown>[] = [];
			const real = window.fetch;
			vi.spyOn(window, "fetch").mockImplementation((url, init) => {
				if (String(url).includes("/api/v3/conversations/")) {
					const version = (digit: string) => ({
						id: `fver_${digit.repeat(24)}`,
						name: "report.pdf",
						contentKey: digit.repeat(64),
					});
					return Promise.resolve(
						Response.json({
							items: [{ id: "file_1", versions: [version("1"), version("2")] }],
							nextCursor: null,
						})
					);
				}
				if (!String(url).includes("/api/v3/shares")) return real(url, init);
				if (init?.method !== "POST") {
					return Promise.resolve(Response.json({ enabled: true, items: [], nextCursor: null }));
				}
				posts.push(JSON.parse(String(init.body)));
				return Promise.resolve(Response.json({ detail: "no" }, { status: 400 }));
			});
			const screen = await editing({ user: { id: "u" }, artifactSharingEnabled: true });
			await newerArrives(screen);
			await userEvent.click(q('[data-testid="share-link-button"]') as Element);
			const create = () =>
				Array.from(
					document.querySelectorAll<HTMLButtonElement>('[data-testid="share-dialog"] button')
				).find((b) => b.textContent?.trim() === "Create link");
			await expect.poll(() => create()?.disabled, slow).toBe(false);
			await userEvent.click(create() as Element);
			await expect.poll(() => posts.length, slow).toBe(1);
			expect(posts[0]).toMatchObject({ fileId: "file_1", versionId: `fver_${"1".repeat(24)}` });
		});

		for (const [kind, saved, pageCount] of [
			["does not load", new TextEncoder().encode("not a PDF"), 0],
			["is read only", minimalPdf(4), 4],
		] as const) {
			it(`lets go after a save whose new version ${kind}`, async () => {
				readOnly.pages = pageCount;
				let posts = 0;
				const real = window.fetch;
				vi.spyOn(window, "fetch").mockImplementation((url, init) => {
					if (!String(url).includes("pdf-edit")) return real(url, init);
					posts += 1;
					const file = { name: "report.pdf", size: 1, sha256: "2".repeat(64) };
					return Promise.resolve(
						Response.json({
							...file,
							version: 2,
							update: { messageId: "m1", runKey: "pdf_editor:k", files: [file] },
						})
					);
				});
				const screen = await editing();
				await type("Grace");
				await userEvent.click(q('[data-testid="pdf-save"]') as Element);
				await expect.poll(() => posts, slow).toBe(1);
				await expect.poll(() => q('[data-testid="pdf-notice"]'), slow).not.toBeNull();

				const registry = registryOf(first, saved);
				await screen.rerender({ fileRegistry: registry });
				await expect.poll(() => q('[data-testid="pdf-edit-bar"]'), slow).toBeNull();
				await expect
					.poll(() => q(".textLayer, [data-testid='pdf-viewer'] [role='alert']"), slow)
					.not.toBeNull();
				await new Promise((resolve) => setTimeout(resolve, 1000));

				await screen.rerender({ fileRegistry: registryOf(first, saved, minimalPdf(3)) });
				await expect.poll(pages, slow).toBe("/ 3");
			});
		}
	}
);
