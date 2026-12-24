import UploadedFile from "./UploadedFile.svelte";
import PreviewPane from "./PreviewPane.svelte";
import { render } from "vitest-browser-svelte";
import { page as browserPage } from "vitest/browser";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MessageFile } from "#lib/types/Message.ts";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";

vi.mock("$app/state", () => ({
	page: {
		data: {},
		url: new URL("http://localhost/conversation/c1"),
		params: { id: "c1" },
		state: {},
	},
}));

beforeEach(() => {
	sidePane.reset();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response("some file text", { status: 200 }))
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

async function openAndCheck(file: MessageFile, href: string, name: string) {
	await render(UploadedFile, { file, canClose: false });
	await browserPage.getByRole("button").first().click();
	const link = browserPage.getByTestId("file-download");
	await expect.element(link).toBeVisible();
	await expect.element(link).toHaveAttribute("href", href);
	await expect.element(link).toHaveAttribute("download", name);
	await expect.element(link).toMatchTextContent("Download");
}

describe("the Download control in a file overlay", () => {
	it("is in the image overlay", async () => {
		await openAndCheck(
			{ type: "hash", value: "imgsha", mime: "image/png", name: "chart.png" },
			"/conversation/c1/output/imgsha",
			"chart.png"
		);
	});

	it("takes the address from a surface that names files its own way", async () => {
		await render(UploadedFile, {
			file: { type: "hash", value: "imgsha", mime: "image/png", name: "chart.png" },
			canClose: false,
			fileBaseUrl: (sha: string) => `/files?agentId=a1&fileId=${sha}`,
		});
		await browserPage.getByRole("button").first().click();
		await expect
			.element(browserPage.getByTestId("file-download"))
			.toHaveAttribute("href", "/files?agentId=a1&fileId=imgsha");
	});

	it("is in the text overlay", async () => {
		await openAndCheck(
			{ type: "hash", value: "txtsha", mime: "text/plain", name: "notes.txt" },
			"/conversation/c1/output/txtsha",
			"notes.txt"
		);
	});

	it("is in the audio panel", async () => {
		await openAndCheck(
			{ type: "hash", value: "audsha", mime: "audio/mpeg", name: "standup.mp3" },
			"/conversation/c1/output/audsha",
			"standup.mp3"
		);
	});

	it("is in the details panel", async () => {
		await openAndCheck(
			{ type: "hash", value: "zipsha", mime: "application/zip", name: "bundle.zip" },
			"/conversation/c1/output/zipsha",
			"bundle.zip"
		);
	});
});

describe("the side-pane preview of a message file", () => {
	it("carries the original file's download for a PDF, and the pane shows it", async () => {
		const file: MessageFile = {
			type: "hash",
			value: "pdfsha",
			mime: "application/pdf",
			name: "report.pdf",
		};
		await render(UploadedFile, { file, canClose: false });
		await browserPage.getByRole("button").first().click();
		await vi.waitFor(() => expect(sidePane.preview?.kind).toBe("pdf"));
		expect(sidePane.preview?.download).toEqual({
			url: "/conversation/c1/output/pdfsha",
			name: "report.pdf",
		});
		const pane = await render(PreviewPane, {});
		const link = pane.getByTestId("file-download");
		await expect.element(link).toHaveAttribute("href", "/conversation/c1/output/pdfsha");
		await expect.element(link).toHaveAttribute("download", "report.pdf");
	});

	it("shows no pane download for a preview that is not a message file", async () => {
		sidePane.openPreview({ kind: "html", title: "index.html", content: "<p>x</p>" });
		const pane = await render(PreviewPane, {});
		await expect.element(pane.getByText("index.html")).toBeVisible();
		expect(pane.baseElement.querySelector('[data-testid="file-download"]')).toBeNull();
	});
});

describe("a withheld file", () => {
	it("opens nothing and gets no plain download", async () => {
		const file = {
			type: "hash",
			value: "secretsha",
			mime: "image/png",
			name: "secret.png",
			withheld: { rule: "Personal data" },
		} as MessageFile;
		await render(UploadedFile, { file, canClose: false, canDownloadWithheld: true });
		await expect.element(browserPage.getByTestId("withheld-download")).toBeVisible();
		await browserPage.getByRole("button").first().click();
		expect(document.querySelector('[data-testid="file-download"]')).toBeNull();
	});
});
