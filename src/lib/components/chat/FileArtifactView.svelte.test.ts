import FileArtifactView from "./FileArtifactView.svelte";
import { render } from "vitest-browser-svelte";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderAsync } from "docx-preview";
import { minimalPdf } from "#lib/utils/minimalPdf.ts";
import { cacheFileBytes, clearFileByteCache } from "#lib/utils/execution/fileIdentity.ts";

// The renderer is a real dependency with its own upstream tests; what is
// under test here is the wiring (and, specifically, the size re-check), so
// the module boundary is mocked, not the zip format.
vi.mock("docx-preview", () => ({
	renderAsync: vi.fn(async (_data: Blob, container: HTMLElement) => {
		container.innerHTML = '<section class="docx-wrapper"><h1>Hi</h1></section>';
	}),
}));

const app = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));
vi.mock("$app/state", () => ({
	page: {
		get data() {
			return app.data;
		},
		url: new URL("http://localhost/"),
		params: {},
		route: { id: null },
		state: {},
	},
	navigating: { from: null, to: null, type: null },
	updated: { current: false, check: async () => false },
}));

const OVERSIZE = 8 * 1024 * 1024 + 1;

function stubFetch(bytes: Uint8Array) {
	const realFetch = globalThis.fetch;
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(bytes.buffer as ArrayBuffer))
	);
	return () => vi.stubGlobal("fetch", realFetch);
}

beforeEach(() => {
	vi.mocked(renderAsync).mockClear();
	vi.mocked(renderAsync).mockImplementation(async (_data: Blob, container: HTMLElement) => {
		container.innerHTML = '<section class="docx-wrapper"><h1>Hi</h1></section>';
	});
});

afterEach(() => {
	app.data = {};
	vi.unstubAllGlobals();
});

describe("FileArtifactView — actual bytes, not just recorded metadata", () => {
	/**
	 * `version.size` is metadata recorded in the message at tool-call time; it
	 * is not the bytes the store actually serves. Each case below records a
	 * small size but serves oversized bytes, so only a post-fetch check on the
	 * real payload — not the pre-fetch metadata gate — can catch it.
	 */

	it("refuses an oversized pdf even though the recorded size is small", async () => {
		const restore = stubFetch(new Uint8Array(OVERSIZE));
		try {
			const screen = await render(FileArtifactView, {
				version: { name: "report.pdf", size: 10, sha256: "abc", version: 1, messageId: "m1" },
				conversationId: "conv1",
			});
			await expect
				.element(screen.getByText("too large to preview", { exact: false }))
				.toBeVisible();
			expect(screen.baseElement.querySelector("iframe")).toBeNull();
		} finally {
			restore();
		}
	});

	it("refuses an oversized docx even though the recorded size is small, without rendering it", async () => {
		const restore = stubFetch(new Uint8Array(OVERSIZE));
		try {
			const screen = await render(FileArtifactView, {
				version: { name: "report.docx", size: 10, sha256: "abc", version: 1, messageId: "m1" },
				conversationId: "conv1",
			});
			await expect
				.element(screen.getByText("too large to preview", { exact: false }))
				.toBeVisible();
			expect(vi.mocked(renderAsync)).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});

	it("refuses an oversized text file even though the recorded size is small", async () => {
		const restore = stubFetch(new Uint8Array(OVERSIZE));
		try {
			const screen = await render(FileArtifactView, {
				version: { name: "notes.txt", size: 10, sha256: "abc", version: 1, messageId: "m1" },
				conversationId: "conv1",
			});
			await expect
				.element(screen.getByText("too large to preview", { exact: false }))
				.toBeVisible();
			expect(screen.baseElement.querySelector("pre")).toBeNull();
		} finally {
			restore();
		}
	});

	it(
		"still previews a pdf whose recorded and actual sizes agree and are within the cap",
		{ timeout: 60_000 },
		async () => {
			const bytes = minimalPdf(1);
			const restore = stubFetch(bytes);
			try {
				const screen = await render(FileArtifactView, {
					version: {
						name: "report.pdf",
						size: bytes.length,
						sha256: "abc",
						version: 1,
						messageId: "m1",
					},
					conversationId: "conv1",
				});
				// pdf.js drew the page in the panel itself.
				// pdf.js draws the pages that are on screen: the pane needs a height, as in the app.
				screen.container.style.height = "500px";
				await vi.waitFor(
					() => expect(screen.baseElement.querySelectorAll(".page canvas").length).toBe(1),
					{ timeout: 30_000 }
				);
				expect(
					screen.baseElement.querySelector('[data-testid="file-artifact-view"]')?.textContent
				).not.toContain("too large to preview");
				// The original is the PDF: the header downloads it, the toolbar adds no twin.
				expect(screen.baseElement.querySelector('[data-testid="pdf-download"]')).toBeNull();
			} finally {
				restore();
			}
		}
	);
});

describe("FileArtifactView — a file whose upload failed", () => {
	const unsaved = (bytes: Uint8Array, sha256: string) => ({
		name: "report.pdf",
		size: bytes.length,
		sha256,
		version: 1,
		messageId: "m1",
		uploaded: false,
	});

	it("says it was not saved when no copy is left, without asking the store", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const bytes = minimalPdf(1);
		const screen = await render(FileArtifactView, {
			version: unsaved(bytes, "f1".repeat(32)),
			conversationId: "conv1",
		});
		await expect.element(screen.getByText(/was not saved/)).toBeVisible();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it(
		"previews from this tab's own bytes while it still holds them",
		{ timeout: 60_000 },
		async () => {
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);
			const bytes = minimalPdf(1);
			const sha = "f2".repeat(32);
			cacheFileBytes(sha, bytes);
			try {
				const screen = await render(FileArtifactView, {
					version: unsaved(bytes, sha),
					conversationId: "conv1",
				});
				// pdf.js draws the pages that are on screen: the pane needs a height, as in the app.
				screen.container.style.height = "500px";
				await vi.waitFor(
					() => expect(screen.baseElement.querySelectorAll(".page canvas").length).toBe(1),
					{ timeout: 30_000 }
				);
				expect(fetchMock).not.toHaveBeenCalled();
			} finally {
				clearFileByteCache();
			}
		}
	);
});

describe("FileArtifactView — image preview", () => {
	// The object URL the image branch creates must not re-trigger the preview
	// effect: when it did, every arriving image restarted the download, so
	// the panel sat on "Loading preview…" forever for every PNG and SVG.
	it.each(["chart.png", "chart.svg"])(
		"shows %s after one fetch instead of reloading it forever",
		async (name) => {
			const bytes = new Uint8Array([137, 80, 78, 71]);
			const fetchMock = vi.fn(async () => new Response(bytes.buffer as ArrayBuffer));
			vi.stubGlobal("fetch", fetchMock);
			const screen = await render(FileArtifactView, {
				version: { name, size: bytes.length, sha256: "abc", version: 1, messageId: "m1" },
				conversationId: "conv1",
			});
			await expect.element(screen.getByAltText(`Preview of ${name}`)).toBeInTheDocument();
			// Give a re-triggered effect time to show itself before counting.
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(screen.getByAltText(`Preview of ${name}`).query()).not.toBeNull();
		}
	);
});

describe("FileArtifactView — editing a PDF", () => {
	const bytes = minimalPdf(1);
	const file = (name: string, sha256: string) => ({
		name,
		size: bytes.length,
		sha256,
		version: 1,
		messageId: "m1",
	});
	const own = { conversationId: "conv1", editable: true, ownFile: true };

	/** Mount the view and wait until the page is drawn and the file has been looked at. */
	async function shown(props: Record<string, unknown>) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(bytes.slice().buffer as ArrayBuffer))
		);
		const screen = await render(FileArtifactView, {
			version: file("report.pdf", "e1".repeat(32)),
			conversationId: "conv1",
			...props,
		});
		screen.container.style.height = "500px";
		await vi.waitFor(
			() => expect(screen.baseElement.querySelector(".textLayer")?.textContent).toContain("Page 1"),
			{ timeout: 30_000 }
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		return () => screen.baseElement.querySelector('[data-testid="pdf-edit"]');
	}

	it("offers Edit for the newest version of the user's own PDF", { timeout: 60_000 }, async () => {
		const edit = await shown(own);
		expect(edit()).not.toBeNull();
	});

	it.each([
		["an older version", { ...own, editable: false }],
		["a shared or read-only view", { ...own, ownFile: false }],
		["a file kept outside the conversation", { ...own, fileUrl: "/kept/report.pdf" }],
	])("offers no Edit for %s", { timeout: 60_000 }, async (_label, props) => {
		const edit = await shown(props);
		expect(edit()).toBeNull();
	});

	it("offers no Edit for an Office document's PDF preview", { timeout: 60_000 }, async () => {
		app.data = { officePreviewEnabled: true };
		const edit = await shown({ ...own, version: file("report.docx", "e2".repeat(32)) });
		expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain("/api/v3/conversations/");
		expect(edit()).toBeNull();
	});
});
