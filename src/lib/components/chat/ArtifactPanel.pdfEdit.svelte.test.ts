import ArtifactPanel from "./ArtifactPanel.svelte";
import { renderWithApp, unmountRendered } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { page as browserPage, userEvent } from "vitest/browser";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { cacheFileBytes, clearFileByteCache } from "#lib/utils/execution/fileIdentity.ts";
import { minimalPdf } from "#lib/utils/minimalPdf.ts";
import type { FileArtifactRegistry } from "#lib/utils/fileArtifacts.ts";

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
