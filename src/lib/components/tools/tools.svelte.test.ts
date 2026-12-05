import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithApp, unmountRendered } from "$lib/components/__tests__/renderWithApp";

const download = vi.hoisted(() => vi.fn());
vi.mock("$lib/utils/fileBlock", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/utils/fileBlock")>()),
	downloadTextAsFile: download,
}));

import ToolsFrame from "./ToolsFrame.svelte";
import TranscriptionTool from "./TranscriptionTool.svelte";
import ExtractionTool from "./ExtractionTool.svelte";

const fetchMock = vi.fn();
let written: string[] = [];

beforeEach(() => {
	vi.stubGlobal("fetch", fetchMock);
	written = [];
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText: async (text: string) => void written.push(text) },
	});
});
afterEach(() => {
	unmountRendered();
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

function pick(input: HTMLInputElement, file: File) {
	const transfer = new DataTransfer();
	transfer.items.add(file);
	input.files = transfer.files;
	input.dispatchEvent(new Event("change", { bubbles: true }));
}
const reply = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const file = (name: string, type: string, size = 12) =>
	new File([new Uint8Array(size)], name, { type });

const transcription = {
	available: true,
	reachable: true,
	models: ["whisper-1"],
	default: "whisper-1" as string | null,
	maxBytes: 25 * 1024 * 1024,
};
const extraction = {
	available: true,
	readers: [{ id: "markitdown", local: true }],
	default: "markitdown" as string | null,
	pdfOnly: false,
	maxBytes: 30 * 1024 * 1024,
};

describe("Tools frame", () => {
	function frame(flags: object, path = "/tools/schedules") {
		return renderWithApp(
			ToolsFrame,
			{ flags, children: (() => {}) as never },
			{ page: { url: new URL(`http://localhost${path}`), data: {} } }
		);
	}

	it("has Schedules, Document extraction and Transcription as sections, linking to their own addresses", () => {
		const view = frame({ chatSchedulesEnabled: true });
		const tabs = view.getByTestId("tools-tabs").element();
		expect([...tabs.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
			"/tools/schedules",
			"/tools/extraction",
			"/tools/transcription",
		]);
		expect(tabs.textContent).toContain("Document extraction");
		expect(tabs.querySelector('[aria-current="page"]')?.getAttribute("href")).toBe(
			"/tools/schedules"
		);
	});

	it("marks the section you are on", () => {
		const view = frame({ chatSchedulesEnabled: true }, "/tools/transcription");
		const tabs = view.getByTestId("tools-tabs").element();
		expect(tabs.querySelector('[aria-current="page"]')?.getAttribute("href")).toBe(
			"/tools/transcription"
		);
	});

	it("leaves Schedules out when scheduled actions are off, and keeps the two tools", () => {
		const view = frame({}, "/tools/extraction");
		const tabs = view.getByTestId("tools-tabs").element();
		expect([...tabs.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
			"/tools/extraction",
			"/tools/transcription",
		]);
	});

	it("gives the phone a section switcher naming the current section", async () => {
		const view = frame({ codeSchedulesEnabled: true }, "/tools/transcription");
		await expect
			.element(view.getByRole("button", { name: /Tools sections: Transcription/ }))
			.toBeVisible();
	});
});

describe("Transcription", () => {
	function mount(status = transcription) {
		return renderWithApp(TranscriptionTool, { status }, { page: { data: {} } });
	}

	it("explains itself, with no form, when no model is set up", async () => {
		const view = mount({ ...transcription, available: false, models: [], default: null });
		await expect.element(view.getByTestId("transcription-unavailable")).toBeVisible();
		await expect.element(view.getByText(/Voice & audio screen/)).toBeVisible();
		expect(view.getByTestId("transcription-form").elements()).toHaveLength(0);
	});

	it("says the service could not be reached when the gateway did not answer", async () => {
		const view = mount({
			...transcription,
			available: false,
			reachable: false,
			models: [],
			default: null,
		});
		await expect.element(view.getByText(/could not be reached just now/)).toBeVisible();
	});

	it("states the 25 MB limit and what is stored", async () => {
		const view = mount();
		await expect.element(view.getByText(/Up to 25 MB per file/)).toBeVisible();
		await expect
			.element(view.getByTestId("transcription-stored"))
			.toHaveTextContent(/Only the transcript is remembered/);
	});

	it("sends the file with the language, shows the transcript, and copies and downloads it", async () => {
		fetchMock.mockResolvedValue(
			reply(200, {
				text: "Buongiorno a tutti",
				model: "whisper-1",
				cached: false,
				filename: "riunione.m4a",
				language: "it",
				durationSeconds: 75,
			})
		);
		const view = mount();
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("riunione.m4a", "audio/mp4")
		);
		await expect.element(view.getByTestId("transcription-file")).toHaveTextContent("riunione.m4a");
		await view.getByLabelText("Language").selectOptions("it");
		await view.getByTestId("transcription-submit").click();

		await expect.element(view.getByTestId("transcription-text")).toHaveTextContent("Buongiorno");
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("/api/v2/tools/transcribe");
		const form = (init as RequestInit).body as FormData;
		expect((form.get("file") as File).name).toBe("riunione.m4a");
		expect(form.get("language")).toBe("it");
		expect(form.has("model")).toBe(false);
		await expect.element(view.getByText("Length: 1:15")).toBeVisible();

		await view.getByTestId("transcription-copy").click();
		await vi.waitFor(() => expect(written).toEqual(["Buongiorno a tutti"]));

		await view.getByTestId("transcription-download.txt").click();
		expect(download).toHaveBeenCalledWith("riunione.txt", "Buongiorno a tutti");
		// Only text comes back from the gateway: no subtitle formats.
		expect(view.getByTestId("transcription-download.srt").elements()).toHaveLength(0);
	});

	it("offers a model picker only when the user has more than one", async () => {
		const one = mount();
		expect(one.getByLabelText("Model").elements()).toHaveLength(0);
		unmountRendered();
		const two = mount({ ...transcription, models: ["whisper-1", "whisper-2"] });
		await expect.element(two.getByLabelText("Model")).toBeVisible();
		pick(
			two.getByTestId("transcription-input").element() as HTMLInputElement,
			file("a.wav", "audio/wav")
		);
		fetchMock.mockResolvedValue(
			reply(200, { text: "x", model: "whisper-2", cached: true, filename: "a.wav" })
		);
		await two.getByLabelText("Model").selectOptions("whisper-2");
		await two.getByTestId("transcription-submit").click();
		const form = (fetchMock.mock.calls[0][1] as RequestInit).body as FormData;
		expect(form.get("model")).toBe("whisper-2");
		await expect.element(two.getByTestId("transcription-cached")).toBeVisible();
	});

	it("shows the server's reason when it fails", async () => {
		fetchMock.mockResolvedValue(
			reply(415, {
				error: '"a.txt" is not a recording the transcription model takes.',
				kind: "unsupported",
			})
		);
		const view = mount();
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("a.txt", "text/plain")
		);
		await view.getByTestId("transcription-submit").click();
		await expect
			.element(view.getByTestId("transcription-error"))
			.toHaveTextContent('"a.txt" is not a recording the transcription model takes.');
		expect(view.getByTestId("transcription-result").elements()).toHaveLength(0);
	});

	it("says so when the request does not go through", async () => {
		fetchMock.mockRejectedValue(new TypeError("offline"));
		const view = mount();
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("a.wav", "audio/wav")
		);
		await view.getByTestId("transcription-submit").click();
		await expect
			.element(view.getByTestId("transcription-error"))
			.toHaveTextContent(/did not go through/);
	});

	it("refuses a file over 25 MB before uploading it", async () => {
		const view = mount({ ...transcription, maxBytes: 1024 });
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("long.wav", "audio/wav", 4096)
		);
		await expect
			.element(view.getByTestId("transcription-error"))
			.toHaveTextContent(/long\.wav is 4\.0 KB: files are limited to 0 MB/);
		await expect.element(view.getByTestId("transcription-submit")).toBeDisabled();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("Document extraction", () => {
	function mount(status = extraction) {
		return renderWithApp(ExtractionTool, { status }, { page: { data: {} } });
	}

	it("explains itself, with no form, when no reader is set up", async () => {
		const view = mount({ ...extraction, available: false, readers: [], default: null });
		await expect.element(view.getByTestId("extraction-unavailable")).toBeVisible();
		await expect.element(view.getByText(/Knowledge screen/)).toBeVisible();
		expect(view.getByTestId("extraction-form").elements()).toHaveLength(0);
	});

	it("states the 30 MB limit, and says PDF only on a PDF-only deployment", async () => {
		const view = mount();
		await expect.element(view.getByText(/Up to 30 MB per file: PDF, Word/)).toBeVisible();
		unmountRendered();
		const pdfOnly = mount({ ...extraction, pdfOnly: true });
		await expect.element(pdfOnly.getByText(/reads PDFs only/)).toBeVisible();
		expect(pdfOnly.getByTestId("extraction-input").element().getAttribute("accept")).toBe(
			".pdf,application/pdf"
		);
	});

	it("asks for pages only for a PDF, and sends the range with the file", async () => {
		fetchMock.mockResolvedValue(
			reply(200, {
				text: "# Report\n\nBody",
				pages: 2,
				filename: "report.pdf",
				mime: "application/pdf",
				reader: "markitdown",
				wholeRead: false,
				pagesIgnored: false,
				readerFallback: false,
			})
		);
		const view = mount();
		const input = view.getByTestId("extraction-input").element() as HTMLInputElement;
		pick(
			input,
			file("notes.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
		);
		await expect.element(view.getByTestId("extraction-file")).toHaveTextContent("notes.docx");
		expect(view.getByLabelText("Pages").elements()).toHaveLength(0);
		pick(input, file("report.pdf", "application/pdf"));
		await view.getByLabelText("Pages").fill("2-3");
		await view.getByTestId("extraction-submit").click();

		await expect.element(view.getByTestId("extraction-text")).toHaveTextContent("# Report");
		const form = (fetchMock.mock.calls[0][1] as RequestInit).body as FormData;
		expect(fetchMock.mock.calls[0][0]).toBe("/api/v2/tools/extract");
		expect(form.get("pages")).toBe("2-3");
		await expect.element(view.getByText("Pages read: 2")).toBeVisible();
		await expect.element(view.getByText("Reader: markitdown")).toBeVisible();

		await view.getByTestId("extraction-copy").click();
		await vi.waitFor(() => expect(written).toEqual(["# Report\n\nBody"]));
		await view.getByTestId("extraction-download.md").click();
		expect(download).toHaveBeenLastCalledWith("report.md", "# Report\n\nBody");
		await view.getByTestId("extraction-download.txt").click();
		expect(download).toHaveBeenLastCalledWith("report.txt", "# Report\n\nBody");
	});

	it("says when the reader read the whole document, or could not apply the range", async () => {
		fetchMock.mockResolvedValueOnce(
			reply(200, {
				text: "two",
				pages: 3,
				filename: "a.pdf",
				mime: "application/pdf",
				wholeRead: true,
				pagesIgnored: false,
				readerFallback: false,
			})
		);
		const view = mount();
		pick(
			view.getByTestId("extraction-input").element() as HTMLInputElement,
			file("a.pdf", "application/pdf")
		);
		await view.getByTestId("extraction-submit").click();
		await expect.element(view.getByTestId("extraction-whole-read")).toBeVisible();

		fetchMock.mockResolvedValueOnce(
			reply(200, {
				text: "all",
				pages: 3,
				filename: "a.pdf",
				mime: "application/pdf",
				wholeRead: true,
				pagesIgnored: true,
				readerFallback: false,
			})
		);
		await view.getByTestId("extraction-submit").click();
		await expect.element(view.getByTestId("extraction-pages-ignored")).toBeVisible();
	});

	it("offers a reader picker only when the user has more than one, and sends the choice", async () => {
		const one = mount();
		expect(one.getByLabelText("Reader").elements()).toHaveLength(0);
		unmountRendered();
		const two = mount({
			...extraction,
			readers: [
				{ id: "markitdown", local: true },
				{ id: "mistral-ocr", local: false },
			],
		});
		pick(
			two.getByTestId("extraction-input").element() as HTMLInputElement,
			file("a.pdf", "application/pdf")
		);
		fetchMock.mockResolvedValue(
			reply(200, {
				text: "x",
				pages: 1,
				filename: "a.pdf",
				mime: "application/pdf",
				wholeRead: false,
				pagesIgnored: false,
				readerFallback: false,
			})
		);
		await two.getByLabelText("Reader").selectOptions("mistral-ocr");
		await two.getByTestId("extraction-submit").click();
		const form = (fetchMock.mock.calls[0][1] as RequestInit).body as FormData;
		expect(form.get("reader")).toBe("mistral-ocr");
	});

	it("shows a long result cut, while Copy and Download keep all of it", async () => {
		const long = "x".repeat(250_000);
		fetchMock.mockResolvedValue(
			reply(200, {
				text: long,
				pages: 400,
				filename: "big.pdf",
				mime: "application/pdf",
				wholeRead: false,
				pagesIgnored: false,
				readerFallback: false,
			})
		);
		const view = mount();
		pick(
			view.getByTestId("extraction-input").element() as HTMLInputElement,
			file("big.pdf", "application/pdf")
		);
		await view.getByTestId("extraction-submit").click();
		await expect.element(view.getByTestId("extraction-truncated")).toBeVisible();
		expect(view.getByTestId("extraction-text").element().textContent).toHaveLength(200_000);
		await view.getByTestId("extraction-download.md").click();
		expect(download.mock.calls.at(-1)?.[1]).toHaveLength(250_000);
	});

	it("shows the reader's own reason when it fails (a privacy rule, a bad type)", async () => {
		fetchMock.mockResolvedValue(
			reply(403, { error: "A privacy rule refused this document.", kind: "refused" })
		);
		const view = mount();
		pick(
			view.getByTestId("extraction-input").element() as HTMLInputElement,
			file("a.pdf", "application/pdf")
		);
		await view.getByTestId("extraction-submit").click();
		await expect
			.element(view.getByTestId("extraction-error"))
			.toHaveTextContent("A privacy rule refused this document.");
	});
});
