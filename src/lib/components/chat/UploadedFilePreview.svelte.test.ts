import UploadedFile from "./UploadedFile.svelte";
import { render } from "vitest-browser-svelte";
import { page as browserPage } from "vitest/browser";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MessageFile } from "#lib/types/Message.ts";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { sha256HexSync } from "#lib/utils/execution/fileIdentity.ts";

vi.mock("#lib/utils/pdfAttachment.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/utils/pdfAttachment.ts")>()),
	// The user's own chat, as ChatWindow sets it up.
	getPdfAttachmentHost: () =>
		inChat
			? {
					conversationId: () => "c1",
					answerMessageId: () => "m2",
					hasFile: () => false,
					fileVersions: () => [],
				}
			: undefined,
}));

vi.mock("$app/state", () => ({
	page: {
		data: {},
		url: new URL("http://localhost/conversation/c1"),
		params: { id: "c1" },
	},
}));

let fetched: string[] = [];
let inChat = false;

beforeEach(() => {
	fetched = [];
	sidePane.preview = null;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			fetched.push(String(input));
			return new Response(new Blob(["%PDF-1.4 test"]), { status: 200 });
		})
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("a PDF attachment", () => {
	it("opens the side pane's PDF preview with the stored file's bytes", async () => {
		const file: MessageFile = {
			type: "hash",
			value: "pdfsha",
			mime: "application/pdf",
			name: "report.pdf",
		};
		await render(UploadedFile, { file, canClose: false });
		await browserPage.getByRole("button").first().click();
		await vi.waitFor(() => expect(sidePane.preview?.kind).toBe("pdf"));
		expect(fetched).toEqual(["/conversation/c1/output/pdfsha"]);
		expect(sidePane.preview?.title).toBe("report.pdf");
		expect(sidePane.preview?.content).toMatch(/^data:application\/pdf/);
	});

	it("previews a file still in the composer without fetching", async () => {
		const file: MessageFile = {
			type: "base64",
			value: btoa("%PDF-1.4 test"),
			mime: "application/pdf",
			name: "draft.pdf",
		};
		await render(UploadedFile, { file, canClose: false });
		await browserPage.getByRole("button").first().click();
		await vi.waitFor(() => expect(sidePane.preview?.kind).toBe("pdf"));
		expect(fetched).toEqual([]);
	});

	it("falls back to the download panel when the file cannot be fetched", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("gone", { status: 404 }))
		);
		const file: MessageFile = {
			type: "hash",
			value: "gonesha",
			mime: "application/pdf",
			name: "lost.pdf",
		};
		await render(UploadedFile, { file, canClose: false });
		await browserPage.getByRole("button").first().click();
		await expect.element(browserPage.getByTestId("file-details")).toBeVisible();
		await expect
			.element(browserPage.getByTestId("file-download"))
			.toHaveAttribute("href", "/conversation/c1/output/gonesha");
		expect(sidePane.preview).toBeNull();
	});
});

describe("a PDF attachment opened before the answer ended", () => {
	const text = "%PDF-1.4 test";
	const sent = (): MessageFile => ({
		type: "base64",
		value: btoa(text),
		mime: "application/pdf",
		name: "report.pdf",
		binary: new File([text], "report.pdf", { type: "application/pdf" }),
	});
	const stored = (): MessageFile => ({
		type: "hash",
		value: sha256HexSync(new TextEncoder().encode(text)),
		mime: "application/pdf",
		name: "report.pdf",
	});
	let status: { latest: boolean; version: number; origin: "attachment" | "output" };

	beforeEach(() => {
		status = { latest: true, version: 1, origin: "attachment" };
		inChat = true;
		sidePane.reset();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				fetched.push(String(input));
				return Response.json(status);
			})
		);
	});

	afterEach(() => (inChat = false));

	async function openWhileSending() {
		const screen = await render(UploadedFile, { file: sent(), canClose: false });
		await browserPage.getByRole("button").first().click();
		await vi.waitFor(() => expect(sidePane.preview?.kind).toBe("pdf"));
		expect(sidePane.preview?.attachment).toBeUndefined();
		return screen;
	}

	it("gets Edit on the open preview once the file is stored", async () => {
		const screen = await openWhileSending();
		const open = sidePane.preview;
		const nonce = sidePane.revealNonce;
		await screen.rerender({ file: stored() });
		await vi.waitFor(() => expect(sidePane.preview?.attachment?.edit).toBeDefined());
		// The same preview, not a new open: the viewer keeps its place.
		expect(sidePane.preview).toBe(open);
		expect(sidePane.revealNonce).toBe(nonce);
		expect(sidePane.preview?.attachment?.edit?.version.sha256).toBe(
			(stored() as { value: string }).value
		);
	});

	it("says so when a newer version arrived meanwhile", async () => {
		status = { latest: false, version: 2, origin: "output" };
		const screen = await openWhileSending();
		await screen.rerender({ file: stored() });
		await vi.waitFor(() => expect(sidePane.preview?.attachment?.newer).toBe("saved"));
		expect(sidePane.preview?.attachment?.edit).toBeUndefined();
	});

	it("leaves another preview, view or a closed pane alone", async () => {
		for (const move of [
			() => sidePane.openPreview({ kind: "html", title: "x", content: "<p>x</p>" }),
			() => sidePane.openLibrary(),
			() => sidePane.close(),
		]) {
			const screen = await openWhileSending();
			const opened = sidePane.preview;
			move();
			await screen.rerender({ file: stored() });
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(opened?.attachment).toBeUndefined();
			expect(sidePane.preview?.attachment).toBeUndefined();
			expect(fetched.filter((url) => url.includes("pdf-edit"))).toEqual([]);
			await screen.unmount();
			sidePane.reset();
			sidePane.preview = null;
		}
	});

	it("offers no Edit when the stored file is not what is shown", async () => {
		const screen = await openWhileSending();
		await screen.rerender({ file: { ...stored(), value: "0".repeat(64) } as MessageFile });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(sidePane.preview?.attachment).toBeUndefined();
	});
});

describe("a file with no preview", () => {
	it("opens a panel with its details and a download", async () => {
		const file: MessageFile = {
			type: "hash",
			value: "zipsha",
			mime: "application/zip",
			name: "bundle.zip",
		};
		await render(UploadedFile, { file, canClose: false });
		await browserPage.getByRole("button").first().click();
		await expect.element(browserPage.getByTestId("file-details")).toBeVisible();
		await expect
			.element(browserPage.getByTestId("file-details-meta"))
			.toMatchTextContent("application/zip");
		await expect
			.element(browserPage.getByTestId("file-download"))
			.toHaveAttribute("href", "/conversation/c1/output/zipsha");
		expect(sidePane.preview).toBeNull();
	});
});
