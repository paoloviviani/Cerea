import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";

const download = vi.hoisted(() => vi.fn());
vi.mock("#lib/utils/fileBlock.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/utils/fileBlock.ts")>()),
	downloadTextAsFile: download,
}));

import { answerUpload } from "#lib/components/__tests__/fakeSendApi.ts";
import type { ToolRunView } from "#lib/types/ToolRun.ts";
import ToolsFrame from "./ToolsFrame.svelte";
import TranscriptionTool from "./TranscriptionTool.svelte";
import ExtractionTool from "./ExtractionTool.svelte";

const fetchMock = vi.fn();
let written: string[] = [];
/** The uploads' own requests; `fetchMock` sees only the tools' calls. */
let uploads: { url: string; method: string; metadata: string }[] = [];

beforeEach(() => {
	uploads = [];
	vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
		const answer = answerUpload(url, init);
		if (!answer) return fetchMock(url, init);
		const metadata = new Headers(init?.headers).get("upload-metadata") ?? "";
		uploads.push({ url, method: init?.method ?? "GET", metadata });
		return Promise.resolve(answer);
	});
	written = [];
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText: async (text: string) => void written.push(text) },
	});
});
afterEach(async () => {
	await unmountRendered();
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

const noHistory = { runs: [], nextCursor: null };
/** A history entry as `/api/v3` sends it. */
const wire = ({ mime, ...run }: ToolRunView) => ({ ...run, type: mime });
/** The body of the nth tool call. */
const bodyOf = (n = 0) => JSON.parse(String((fetchMock.mock.calls[n][1] as RequestInit).body));
const purposeOf = (metadata: string) =>
	atob(/purpose ([^,]+)/.exec(metadata)?.[1] ?? "") || "message";
/** A refusal as `/api/v3` words it. */
const refusal = (status: number, detail: string, code = "invalid_request") =>
	reply(status, { detail, code });
const entry = (over: Partial<ToolRunView> = {}): ToolRunView => ({
	id: "a".repeat(24),
	tool: "transcription" as const,
	name: "riunione.m4a",
	mime: "audio/mp4",
	size: 2 * 1024 * 1024,
	createdAt: "2026-12-05T10:00:00.000Z",
	updatedAt: "2026-12-05T10:00:00.000Z",
	producedBy: "whisper-1",
	results: [
		{
			key: "k1",
			options: { model: "whisper-1", language: "it", pages: "" },
			producedBy: "whisper-1",
			chars: 18,
			createdAt: "2026-12-05T10:00:00.000Z",
		},
	],
	...over,
});

const transcription = {
	available: true,
	reachable: true,
	models: ["whisper-1"],
	default: "whisper-1" as string | null,
	maxBytes: 25 * 1024 * 1024,
};
const extraction = {
	available: true,
	reachable: true,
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

	it("has Schedules, Document extraction and Transcription as sections, linking to their own addresses", async () => {
		const view = await frame({ chatSchedulesEnabled: true });
		const tabs = view.getByTestId("tools-tabs").element();
		expect([...tabs.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
			"/tools/schedules",
			"/tools/extraction",
			"/tools/transcription",
			"/tools/speech",
		]);
		expect(tabs.textContent).toContain("Document extraction");
		expect(tabs.querySelector('[aria-current="page"]')?.getAttribute("href")).toBe(
			"/tools/schedules"
		);
	});

	it("marks the section you are on", async () => {
		const view = await frame({ chatSchedulesEnabled: true }, "/tools/transcription");
		const tabs = view.getByTestId("tools-tabs").element();
		expect(tabs.querySelector('[aria-current="page"]')?.getAttribute("href")).toBe(
			"/tools/transcription"
		);
	});

	it("leaves Schedules out when scheduled actions are off, and keeps the two tools", async () => {
		const view = await frame({}, "/tools/extraction");
		const tabs = view.getByTestId("tools-tabs").element();
		expect([...tabs.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
			"/tools/extraction",
			"/tools/transcription",
			"/tools/speech",
		]);
	});

	it("gives the phone a section switcher naming the current section", async () => {
		const view = await frame({ codeSchedulesEnabled: true }, "/tools/transcription");
		await expect
			.element(view.getByRole("button", { name: /Tools sections: Transcription/ }))
			.toBeVisible();
	});
});

describe("Transcription", () => {
	function mount(status = transcription) {
		return renderWithApp(TranscriptionTool, { status, history: noHistory }, { page: { data: {} } });
	}

	it("explains itself, with no form, when no model is set up", async () => {
		const view = await mount({ ...transcription, available: false, models: [], default: null });
		await expect.element(view.getByTestId("transcription-unavailable")).toBeVisible();
		await expect.element(view.getByText(/Voice & audio screen/)).toBeVisible();
		expect(view.getByTestId("transcription-form").elements()).toHaveLength(0);
	});

	it("says the service could not be reached when the gateway did not answer", async () => {
		const view = await mount({
			...transcription,
			available: false,
			reachable: false,
			models: [],
			default: null,
		});
		await expect.element(view.getByText(/could not be reached just now/)).toBeVisible();
		await expect.element(view.getByText("Transcription cannot be reached")).toBeVisible();
		expect(view.getByText("Transcription is not set up").elements()).toHaveLength(0);
	});

	it("states the 25 MB limit and what is stored", async () => {
		const view = await mount();
		await expect.element(view.getByText(/Up to 25 MB per file/)).toBeVisible();
		await expect
			.element(view.getByTestId("transcription-kept"))
			.toMatchTextContent(/Kept until you delete it/);
	});

	it("sends the file with the language, shows the transcript, and copies and downloads it", async () => {
		fetchMock.mockResolvedValue(
			reply(200, {
				text: "Buongiorno a tutti",
				model: "whisper-1",
				cached: false,
				name: "riunione.m4a",
				language: "it",
				durationSeconds: 75,
			})
		);
		const view = await mount();
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("riunione.m4a", "audio/mp4")
		);
		await expect.element(view.getByTestId("transcription-file")).toMatchTextContent("riunione.m4a");
		await view.getByLabelText("Language").selectOptions("it");
		await view.getByTestId("transcription-submit").click();

		await expect.element(view.getByTestId("transcription-text")).toMatchTextContent("Buongiorno");
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("/api/v3/tools/transcripts");
		expect((init as RequestInit).method).toBe("POST");
		expect(uploads[0].metadata).toContain(`filename ${btoa("riunione.m4a")}`);
		expect(purposeOf(uploads[0].metadata)).toBe("recording");
		expect(bodyOf()).toEqual({ uploadId: expect.stringMatching(/^up\d+$/), language: "it" });
		await expect.element(view.getByText("Length: 1:15")).toBeVisible();

		await view.getByTestId("transcription-copy").click();
		await vi.waitFor(() => expect(written).toEqual(["Buongiorno a tutti"]));

		await view.getByTestId("transcription-download.txt").click();
		expect(download).toHaveBeenCalledWith("riunione.txt", "Buongiorno a tutti");
		// Only text comes back from the gateway: no subtitle formats.
		expect(view.getByTestId("transcription-download.srt").elements()).toHaveLength(0);
	});

	it("offers a model picker only when the user has more than one", async () => {
		const one = await mount();
		expect(one.getByLabelText("Model").elements()).toHaveLength(0);
		await unmountRendered();
		const two = await mount({ ...transcription, models: ["whisper-1", "whisper-2"] });
		await expect.element(two.getByLabelText("Model")).toBeVisible();
		pick(
			two.getByTestId("transcription-input").element() as HTMLInputElement,
			file("a.wav", "audio/wav")
		);
		fetchMock.mockResolvedValue(
			reply(200, { text: "x", model: "whisper-2", cached: true, name: "a.wav" })
		);
		await two.getByLabelText("Model").selectOptions("whisper-2");
		await two.getByTestId("transcription-submit").click();
		expect(bodyOf().model).toBe("whisper-2");
		await expect.element(two.getByTestId("transcription-cached")).toBeVisible();
	});

	it("shows the server's reason when it fails", async () => {
		fetchMock.mockResolvedValue(
			refusal(415, '"a.txt" is not a recording the transcription model takes.')
		);
		const view = await mount();
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("a.txt", "text/plain")
		);
		await view.getByTestId("transcription-submit").click();
		await expect
			.element(view.getByTestId("transcription-error"))
			.toMatchTextContent('"a.txt" is not a recording the transcription model takes.');
		expect(view.getByTestId("transcription-result").elements()).toHaveLength(0);
		// Nothing was kept: the upload is removed.
		await vi.waitFor(() => expect(uploads.map((u) => u.method)).toContain("DELETE"));
	});

	it("says so when the request does not go through", async () => {
		fetchMock.mockRejectedValue(new TypeError("offline"));
		const view = await mount();
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("a.wav", "audio/wav")
		);
		await view.getByTestId("transcription-submit").click();
		await expect
			.element(view.getByTestId("transcription-error"))
			.toMatchTextContent(/did not go through/);
	});

	it("refuses a file over 25 MB before uploading it", async () => {
		const view = await mount({ ...transcription, maxBytes: 1024 });
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("long.wav", "audio/wav", 4096)
		);
		await expect
			.element(view.getByTestId("transcription-error"))
			.toMatchTextContent(/long\.wav is 4\.0 KB: files are limited to 0 MB/);
		await expect.element(view.getByTestId("transcription-submit")).toBeDisabled();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("Document extraction", () => {
	function mount(status = extraction) {
		return renderWithApp(ExtractionTool, { status, history: noHistory }, { page: { data: {} } });
	}

	it("explains itself, with no form, when no reader is set up", async () => {
		const view = await mount({ ...extraction, available: false, readers: [], default: null });
		await expect.element(view.getByTestId("extraction-unavailable")).toBeVisible();
		await expect.element(view.getByText(/Knowledge screen/)).toBeVisible();
		expect(view.getByTestId("extraction-form").elements()).toHaveLength(0);
	});

	it("says so in the title when the readers could not be listed", async () => {
		const view = await mount({
			...extraction,
			available: false,
			reachable: false,
			readers: [],
			default: null,
		});
		await expect.element(view.getByText("Document extraction cannot be reached")).toBeVisible();
		await expect.element(view.getByText(/could not be reached just now/)).toBeVisible();
		expect(view.getByText("Document extraction is not set up").elements()).toHaveLength(0);
	});

	it("states the 30 MB limit, and says PDF only on a PDF-only deployment", async () => {
		const view = await mount();
		await expect.element(view.getByText(/Up to 30 MB per file: PDF, Word/)).toBeVisible();
		await unmountRendered();
		const pdfOnly = await mount({ ...extraction, pdfOnly: true });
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
				name: "report.pdf",
				type: "application/pdf",
				documentReaderId: "markitdown",
				wholeRead: false,
				pagesIgnored: false,
				readerFallback: false,
			})
		);
		const view = await mount();
		const input = view.getByTestId("extraction-input").element() as HTMLInputElement;
		pick(
			input,
			file("notes.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
		);
		await expect.element(view.getByTestId("extraction-file")).toMatchTextContent("notes.docx");
		expect(view.getByLabelText("Pages").elements()).toHaveLength(0);
		pick(input, file("report.pdf", "application/pdf"));
		await view.getByLabelText("Pages").fill("2-3");
		await view.getByTestId("extraction-submit").click();

		await expect.element(view.getByTestId("extraction-text")).toMatchTextContent("# Report");
		expect(fetchMock.mock.calls[0][0]).toBe("/api/v3/tools/extractions");
		expect(purposeOf(uploads[0].metadata)).toBe("message");
		expect(bodyOf().pages).toBe("2-3");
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
				name: "a.pdf",
				type: "application/pdf",
				wholeRead: true,
				pagesIgnored: false,
				readerFallback: false,
			})
		);
		const view = await mount();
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
				name: "a.pdf",
				type: "application/pdf",
				wholeRead: true,
				pagesIgnored: true,
				readerFallback: false,
			})
		);
		await view.getByTestId("extraction-submit").click();
		await expect.element(view.getByTestId("extraction-pages-ignored")).toBeVisible();
	});

	it("offers a reader picker only when the user has more than one, and sends the choice", async () => {
		const one = await mount();
		expect(one.getByLabelText("Reader").elements()).toHaveLength(0);
		await unmountRendered();
		const two = await mount({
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
				name: "a.pdf",
				type: "application/pdf",
				wholeRead: false,
				pagesIgnored: false,
				readerFallback: false,
			})
		);
		await two.getByLabelText("Reader").selectOptions("mistral-ocr");
		await two.getByTestId("extraction-submit").click();
		expect(bodyOf().documentReaderId).toBe("mistral-ocr");
	});

	it("shows a long result cut, while Copy and Download keep all of it", async () => {
		const long = "x".repeat(250_000);
		fetchMock.mockResolvedValue(
			reply(200, {
				text: long,
				pages: 400,
				name: "big.pdf",
				type: "application/pdf",
				wholeRead: false,
				pagesIgnored: false,
				readerFallback: false,
			})
		);
		const view = await mount();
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
			refusal(403, "A privacy rule refused this document.", "file_withheld")
		);
		const view = await mount();
		pick(
			view.getByTestId("extraction-input").element() as HTMLInputElement,
			file("a.pdf", "application/pdf")
		);
		await view.getByTestId("extraction-submit").click();
		await expect
			.element(view.getByTestId("extraction-error"))
			.toMatchTextContent("A privacy rule refused this document.");
	});
});

describe("Recent: the Tools history", () => {
	const first = entry();
	const second = entry({ id: "b".repeat(24), name: "intervista.wav", size: 900 });
	const stored = {
		run: wire(first),
		result: {
			text: "Buongiorno a tutti",
			model: "whisper-1",
			language: "it",
			name: "riunione.m4a",
			key: "k1",
		},
	};

	function mount(
		history: { runs: ToolRunView[]; nextCursor: string | null } = {
			runs: [second, first],
			nextCursor: null,
		},
		status = transcription
	) {
		return renderWithApp(TranscriptionTool, { status, history }, { page: { data: {} } });
	}

	it("says plainly what is kept, in both tools, and an empty list says it is empty", async () => {
		const view = await mount({ runs: [], nextCursor: null });
		await expect
			.element(view.getByTestId("transcription-kept"))
			.toMatchTextContent("Kept until you delete it.");
		await expect.element(view.getByTestId("transcription-recent-empty")).toBeVisible();
		await unmountRendered();
		const docs = await renderWithApp(
			ExtractionTool,
			{ status: extraction, history: noHistory },
			{ page: { data: {} } }
		);
		await expect
			.element(docs.getByTestId("extraction-kept"))
			.toMatchTextContent("Kept until you delete it.");
	});

	it("lists the entries as given (newest first) with name, size, tool and model", async () => {
		const view = await mount();
		const items = view.getByTestId("transcription-recent-item").elements();
		expect(items).toHaveLength(2);
		expect(items[0].textContent).toContain("intervista.wav");
		expect(items[0].textContent).toContain("900 B");
		expect(items[1].textContent).toContain("riunione.m4a");
		expect(items[1].textContent).toContain("2.0 MB");
		expect(items[1].textContent).toContain("Transcription");
		expect(items[1].textContent).toContain("whisper-1");
	});

	it("opens an entry to show its result again, with the options it ran with", async () => {
		fetchMock.mockResolvedValue(reply(200, stored));
		const view = await mount();
		await view.getByTestId("transcription-recent-open").nth(1).click();
		await expect.element(view.getByTestId("transcription-text")).toMatchTextContent("Buongiorno");
		expect(fetchMock.mock.calls[0][0]).toBe(`/api/v3/tools/runs/${first.id}`);
		await expect.element(view.getByTestId("transcription-file")).toMatchTextContent("riunione.m4a");
		expect((view.getByLabelText("Language").element() as HTMLSelectElement).value).toBe("it");
		await view.getByTestId("transcription-copy").click();
		await vi.waitFor(() => expect(written).toEqual(["Buongiorno a tutti"]));
		await view.getByTestId("transcription-download.txt").click();
		expect(download).toHaveBeenCalledWith("riunione.txt", "Buongiorno a tutti");
	});

	it("runs an opened entry again by id, without the file, with the options now chosen", async () => {
		fetchMock.mockResolvedValueOnce(reply(200, stored));
		const view = await mount();
		await view.getByTestId("transcription-recent-open").nth(1).click();
		await expect.element(view.getByTestId("transcription-text")).toBeVisible();
		await view.getByLabelText("Language").selectOptions("en");
		fetchMock.mockResolvedValueOnce(
			reply(200, {
				text: "Good morning everyone",
				model: "whisper-1",
				cached: false,
				name: "riunione.m4a",
				run: wire({ ...first, results: [...first.results, { ...first.results[0], key: "k2" }] }),
			})
		);
		await view.getByTestId("transcription-submit").click();
		await expect
			.element(view.getByTestId("transcription-text"))
			.toMatchTextContent("Good morning everyone");
		expect(bodyOf(1)).toEqual({ runId: first.id, language: "en" });
		expect(uploads).toEqual([]);
		// The entry stays one entry, now with two results.
		expect(view.getByTestId("transcription-recent-item").elements()).toHaveLength(2);
		await expect.element(view.getByText("2 results")).toBeVisible();
	});

	it("says when the stored result was reused and nothing was billed", async () => {
		fetchMock.mockResolvedValueOnce(reply(200, stored));
		const view = await mount();
		await view.getByTestId("transcription-recent-open").nth(1).click();
		await expect.element(view.getByTestId("transcription-text")).toBeVisible();
		fetchMock.mockResolvedValueOnce(
			reply(200, { ...stored.result, cached: true, run: wire(first), name: "riunione.m4a" })
		);
		await view.getByTestId("transcription-submit").click();
		await expect.element(view.getByTestId("transcription-cached")).toBeVisible();
	});

	it("puts a new run at the top of the list and works on its stored file from then on", async () => {
		const made = entry({
			id: "c".repeat(24),
			name: "nuova.wav",
			createdAt: "2026-12-06T09:00:00.000Z",
		});
		fetchMock.mockResolvedValueOnce(
			reply(200, {
				text: "ciao",
				model: "whisper-1",
				cached: false,
				name: "nuova.wav",
				run: wire(made),
			})
		);
		const view = await mount();
		pick(
			view.getByTestId("transcription-input").element() as HTMLInputElement,
			file("nuova.wav", "audio/wav")
		);
		await view.getByTestId("transcription-submit").click();
		await expect.element(view.getByTestId("transcription-text")).toMatchTextContent("ciao");
		const names = view
			.getByTestId("transcription-recent-item")
			.elements()
			.map((el) => el.textContent ?? "");
		expect(names).toHaveLength(3);
		expect(names[0]).toContain("nuova.wav");
		await expect
			.element(view.getByTestId("transcription-submit"))
			.toMatchTextContent("Run again with these options");
	});

	it("deletes an entry after a confirmation, and clears it from the page if it was open", async () => {
		fetchMock.mockResolvedValueOnce(reply(200, stored));
		const view = await mount();
		await view.getByTestId("transcription-recent-open").nth(1).click();
		await expect.element(view.getByTestId("transcription-text")).toBeVisible();

		await view.getByTestId("transcription-recent-delete").nth(1).click();
		await expect
			.element(view.getByTestId("transcription-recent-confirm"))
			.toMatchTextContent(/file and its results are deleted for good/);
		// Cancelling deletes nothing.
		await view.getByTestId("transcription-recent-cancel").click();
		expect(fetchMock).toHaveBeenCalledTimes(1);

		fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
		await view.getByTestId("transcription-recent-delete").nth(1).click();
		await view.getByTestId("transcription-recent-confirm-delete").click();
		await vi.waitFor(() =>
			expect(view.getByTestId("transcription-recent-item").elements()).toHaveLength(1)
		);
		const [url, init] = fetchMock.mock.calls[1];
		expect(url).toBe(`/api/v3/tools/runs/${first.id}`);
		expect((init as RequestInit).method).toBe("DELETE");
		expect(view.getByTestId("transcription-result").elements()).toHaveLength(0);
		await expect
			.element(view.getByTestId("transcription-file"))
			.toMatchTextContent("No file chosen");
	});

	it("says so when a delete does not go through, and keeps the entry", async () => {
		fetchMock.mockResolvedValueOnce(reply(500, { error: "x" }));
		const view = await mount();
		await view.getByTestId("transcription-recent-delete").nth(0).click();
		await view.getByTestId("transcription-recent-confirm-delete").click();
		await expect
			.element(view.getByTestId("transcription-recent-error"))
			.toMatchTextContent(/could not be deleted/);
		expect(view.getByTestId("transcription-recent-item").elements()).toHaveLength(2);
	});

	it("caps the list at the page it was given and loads the next one on Show more", async () => {
		const more = entry({ id: "d".repeat(24), name: "vecchia.wav" });
		fetchMock.mockResolvedValueOnce(reply(200, { items: [wire(more)], nextCursor: null }));
		const view = await mount({ runs: [second, first], nextCursor: "c1" });
		await view.getByTestId("transcription-recent-more").click();
		await vi.waitFor(() =>
			expect(view.getByTestId("transcription-recent-item").elements()).toHaveLength(3)
		);
		expect(fetchMock.mock.calls[0][0]).toBe("/api/v3/tools/runs?tool=transcription&cursor=c1");
		expect(view.getByTestId("transcription-recent-more").elements()).toHaveLength(0);
	});

	it("drops an entry that is already gone when it is opened", async () => {
		fetchMock.mockResolvedValueOnce(refusal(404, "That entry no longer exists.", "not_found"));
		const view = await mount();
		await view.getByTestId("transcription-recent-open").nth(0).click();
		await expect
			.element(view.getByTestId("transcription-error"))
			.toMatchTextContent(/no longer exists/);
		expect(view.getByTestId("transcription-recent-item").elements()).toHaveLength(1);
	});

	it("opens a document entry and restores its pages and reader", async () => {
		const doc = entry({
			id: "e".repeat(24),
			tool: "extraction" as const,
			name: "report.pdf",
			mime: "application/pdf",
			results: [
				{
					key: "k",
					options: { model: "mistral-ocr", language: "", pages: "2,3" },
					chars: 3,
					createdAt: "2026-12-05T10:00:00.000Z",
				},
			],
		});
		fetchMock.mockResolvedValueOnce(
			reply(200, {
				run: wire(doc),
				result: {
					text: "# R",
					pages: 2,
					type: "application/pdf",
					name: "report.pdf",
					key: "k",
				},
			})
		);
		const view = await renderWithApp(
			ExtractionTool,
			{
				status: {
					...extraction,
					readers: [
						{ id: "markitdown", local: true },
						{ id: "mistral-ocr", local: false },
					],
				},
				history: { runs: [doc], nextCursor: null },
			},
			{ page: { data: {} } }
		);
		await view.getByTestId("extraction-recent-open").click();
		await expect.element(view.getByTestId("extraction-text")).toMatchTextContent("# R");
		expect((view.getByLabelText("Pages").element() as HTMLInputElement).value).toBe("2,3");
		expect((view.getByLabelText("Reader").element() as HTMLSelectElement).value).toBe(
			"mistral-ocr"
		);
	});
});
