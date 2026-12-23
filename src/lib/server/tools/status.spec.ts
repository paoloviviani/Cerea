import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	probe: vi.fn(),
	resolveTranscription: vi.fn(),
	readers: vi.fn(),
	resolveExtractor: vi.fn(),
	direct: vi.fn(),
	speech: vi.fn(),
}));
vi.mock("#lib/server/transcription.ts", () => ({
	probeTranscriptionModels: mocks.probe,
	resolveTranscriptionModel: mocks.resolveTranscription,
}));
vi.mock("#lib/server/knowledge/readers.ts", () => ({ readerModelsFor: mocks.readers }));
vi.mock("#lib/server/files/extractDocument.ts", () => ({
	resolveExtractorModel: mocks.resolveExtractor,
	directOcrConfigured: mocks.direct,
}));
vi.mock("#lib/server/speech.ts", () => ({ speechStatus: mocks.speech }));

const { toolsStatus } = await import("./status");

beforeEach(() => {
	vi.clearAllMocks();
	mocks.direct.mockReturnValue(false);
	mocks.probe.mockResolvedValue({ models: ["w1", "w2"], reachable: true, configured: true });
	mocks.resolveTranscription.mockResolvedValue({ model: "w1" });
	mocks.readers.mockResolvedValue([{ id: "markitdown", local: true }]);
	mocks.resolveExtractor.mockResolvedValue("markitdown");
	mocks.speech.mockResolvedValue({
		available: true,
		reachable: true,
		models: ["speech-a"],
		default: "speech-a",
		maxCharacters: 10_000,
	});
});

describe("toolsStatus", () => {
	it("lists the models and readers the user may pick and the defaults, with the limits", async () => {
		expect(await toolsStatus("tok")).toEqual({
			speech: {
				available: true,
				reachable: true,
				models: ["speech-a"],
				default: "speech-a",
				maxCharacters: 10_000,
			},
			transcription: {
				available: true,
				reachable: true,
				models: ["w1", "w2"],
				default: "w1",
				maxBytes: 25 * 1024 * 1024,
			},
			extraction: {
				available: true,
				reachable: true,
				readers: [{ id: "markitdown", local: true }],
				default: "markitdown",
				pdfOnly: false,
				maxBytes: 30 * 1024 * 1024,
			},
		});
	});

	it("marks a section unavailable when nothing backs it, and says whether the gateway answered", async () => {
		mocks.probe.mockResolvedValue({ models: [], reachable: false, configured: true });
		mocks.resolveTranscription.mockResolvedValue({ model: null });
		mocks.readers.mockResolvedValue(null);
		mocks.resolveExtractor.mockResolvedValue(null);
		const status = await toolsStatus("tok");
		expect(status.transcription).toMatchObject({ available: false, reachable: false, models: [] });
		expect(status.extraction).toMatchObject({
			available: false,
			reachable: false,
			readers: [],
			default: null,
		});
	});

	it("survives a failing lookup instead of failing the page", async () => {
		mocks.probe.mockRejectedValue(new Error("down"));
		mocks.resolveTranscription.mockRejectedValue(new Error("down"));
		mocks.readers.mockRejectedValue(new Error("down"));
		mocks.resolveExtractor.mockRejectedValue(new Error("down"));
		const status = await toolsStatus("tok");
		expect(status.transcription.available).toBe(false);
		expect(status.extraction.available).toBe(false);
	});

	it("reports a PDF-only deployment (a direct OCR endpoint)", async () => {
		mocks.direct.mockReturnValue(true);
		expect((await toolsStatus("tok")).extraction.pdfOnly).toBe(true);
	});

	it("asks nothing without a token", async () => {
		const status = await toolsStatus(undefined);
		expect(status.transcription.available).toBe(false);
		expect(status.extraction.available).toBe(false);
		expect(mocks.probe).not.toHaveBeenCalled();
	});
});
