import { beforeEach, describe, expect, it, vi } from "vitest";

const resolve = vi.hoisted(() => vi.fn());
vi.mock("$lib/server/transcription", () => ({ resolveTranscriptionModel: resolve }));
vi.mock("$lib/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { transcribeGate } = await import("./transcribeGate");

beforeEach(() => {
	resolve.mockReset();
});

describe("transcribeGate", () => {
	it("offers the tool with the model an attachment would use", async () => {
		resolve.mockResolvedValue({ model: "whisper-1", source: "first-available" });
		expect(await transcribeGate("tok")).toEqual({ token: "tok", model: "whisper-1" });
	});

	it("is absent without a credential, a model, or an answer", async () => {
		expect(await transcribeGate(undefined)).toBeUndefined();
		expect(resolve).not.toHaveBeenCalled();
		resolve.mockResolvedValue({ model: null, source: "none" });
		expect(await transcribeGate("tok")).toBeUndefined();
		resolve.mockImplementation(() => {
			throw new Error("down");
		});
		expect(await transcribeGate("tok")).toBeUndefined();
	});
});
