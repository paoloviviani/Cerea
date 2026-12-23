import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import SpeechTool from "./SpeechTool.svelte";

const fetchMock = vi.fn();
const status = {
	available: true,
	reachable: true,
	models: ["kokoro", "kokoro-2"],
	default: "kokoro",
	maxCharacters: 10_000,
};

beforeEach(() => {
	vi.stubGlobal("fetch", fetchMock);
	Object.defineProperty(URL, "createObjectURL", {
		configurable: true,
		value: vi.fn(() => "blob:speech"),
	});
	Object.defineProperty(URL, "revokeObjectURL", {
		configurable: true,
		value: vi.fn(),
	});
	fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
		if (init?.method === "POST") {
			return new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: {
					"content-type": "audio/mpeg",
					"content-disposition": 'inline; filename="speech.mp3"',
				},
			});
		}
		return new Response(
			JSON.stringify({ voices: [{ id: "af_heart", label: "Heart (af_heart)" }] }),
			{ status: 200, headers: { "content-type": "application/json" } }
		);
	});
});

afterEach(async () => {
	await unmountRendered();
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("Speech tool", () => {
	it("synthesizes text with voice and speed and offers audio playback and download", async () => {
		const view = await renderWithApp(SpeechTool, { status });
		await view.getByLabelText("Text to speak").fill("Hello Kokoro");
		await view.getByLabelText("Speaking speed").fill("1.5");
		await view.getByTestId("speech-submit").click();

		await expect.element(view.getByTestId("speech-result")).toBeVisible();
		const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
		expect(post).toBeDefined();
		expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
			input: "Hello Kokoro",
			model: "kokoro",
			voice: "af_heart",
			speed: 1.5,
			response_format: "mp3",
		});
		await expect
			.element(view.getByLabelText("Generated speech audio"))
			.toHaveAttribute("src", "blob:speech");
		await expect
			.element(view.getByTestId("speech-download"))
			.toHaveAttribute("download", "speech.mp3");
	});

	it("explains when no speech model is available", async () => {
		const view = await renderWithApp(SpeechTool, {
			status: { ...status, available: false, models: [], default: null },
		});
		await expect.element(view.getByTestId("speech-unavailable")).toBeVisible();
		expect(view.getByTestId("speech-form").elements()).toHaveLength(0);
	});
});
